// Pixel ground vocabulary for villagers (plan 2.3 / 2.5, contract C3).
//
// Every body stands on exactly one baked contact shadow. Action-needed states
// (waiting on you, errored, rate-limited) carry Tier-A solid status rings;
// routine WORKING (emerald split arc) and WAITING (outlined amber dashed arc)
// carry static Tier-B ground marks admitted under MarkGovernor WORKING tier,
// while IDLE stands on shadow-only feet (relaxed 2026-11-23, operator
// decision). Selected villagers carry a 2-texel Tier-A palette-gold ring with
// a #140e0a keyline (brighter than the 1-texel cream hover ring). Under
// non-idle states without a status ring, W7.4 keeps the quiet 1-texel repo
// course hugging the contact shadow. A teammate Claude Code gave a colour
// wears that colour there instead, at full strength and in every state.
//
// All marks are cached stamps rasterised on the world texel grid (hard 1-texel
// edges, no anti-aliasing, no gradients). The Canvas fallback blits them with
// drawImage. The resident GPU renderers receive the same canvases as ground
// records. Lamp trails use revisioned slots outside the albedo page.

import { ART_RAMPS, EFFECT_COLORS, RESERVED_STATUS } from '../../config/artPalette.js';
import { AgentStatus } from '../../domain/value-objects/AgentStatus.js';
import { releaseCanvasBackingStore } from './CanvasBudget.js';
import {
    POINT_CAST_RGB, frameCastLighting, pointCastFrame, pointCastRaster, pointCastSpecFor,
    rasterizeCourseAlpha, villagerCastLighting, villagerCastStamps,
} from './RakingLight.js';
import { admitRoutineStatusArc, stillWorkState } from './MarkGovernor.js';
import { bootWakeFor } from './WetFootsteps.js';
import { LABEL_INK } from './WorldLabelKit.js';
import { normalizeChiefOfStaffScope } from './ChiefOfStaffRegalia.js';

// Warm near-black shared with the body rim (plan 2.4).
const SHADOW_RGB = [26, 20, 16];
const KEYLINE_RGB = [20, 14, 10]; // #140e0a dark ink keyline
const SHADOW_OUTER_ALPHA = 96;    // ~0.38 — firmer outer grounding course (relaxed 2026-11-23, operator decision)
const SHADOW_CORE_ALPHA = 188;    // ~0.74 — firmer boot contact grounding (relaxed 2026-11-23, operator decision)
const KEYLINE_ALPHA = 150;        // dark course beneath a ring, lifts it off pale ground
const SELECTED_KEYLINE_ALPHA = 240;
const ROUTINE_KEYLINE_ALPHA = 225;

const SHADOW_MIN_WIDTH = 14;
const SHADOW_MAX_WIDTH = 40;
// Contact shadow is ~0.84x the body's content width; rings sit just outside it
// (relaxed 2026-11-23, operator decision).
const SHADOW_WIDTH_RATIO = 0.84;
const SHADOW_ASPECT = 0.38;
const RING_ASPECT = 0.44;
const SELECTED_RING_PAD = 12;
export const COS_DAIS_PAD = Object.freeze({ project: 4, global: 6 });
const STATUS_RING_PAD = 6;
const HOVER_RING_PAD = 8;
// The repo course sits one texel outside the contact shadow, inside every
// status, hover and selection ring, at a lighter strength than they do.
const REPO_RING_PAD = 2;
const PORTAL_RING_PAD = 2;
const REPO_RING_ALPHA = 200;
const REPO_KEYLINE_ALPHA = 96;
const HOVER_RING_ALPHA = 225;
const PORTAL_COMPASS_RING = ART_RAMPS.seaPath[2];
const PORTAL_COMPASS_POINT = ART_RAMPS.seaPath[3];
const PORTAL_COMPASS_ALPHA = 220;
const PORTAL_COMPASS_POINT_ALPHA = 245;
const PORTAL_KEYLINE_ALPHA = 175;

// Tier-A palette gold for selection (outer gleam L=0.74, inner body S=0.68)
// and quieter parchment cream for 1-texel hover.
export const SELECTED_RING_GOLD = ART_RAMPS.trimGold[3];
const SELECTED_RING_GOLD_INNER = EFFECT_COLORS.success;
const HOVER_RING_COLOR = LABEL_INK.text;

// Feet sit at the anchor; the shadow centre rides one texel below it.
const GROUND_MARK_FOOT_Y = 1;

const ACTION_NEEDED_RING = Object.freeze({
    [AgentStatus.WAITING_ON_USER]: RESERVED_STATUS.needsYou,
    [AgentStatus.ERRORED]: RESERVED_STATUS.error,
    [AgentStatus.RATE_LIMITED]: RESERVED_STATUS.rateLimited,
});

const ROUTINE_STATUS_RING = Object.freeze({
    [AgentStatus.WORKING]: Object.freeze({ kind: 'working', color: RESERVED_STATUS.working }),
    [AgentStatus.WAITING]: Object.freeze({ kind: 'waiting', color: RESERVED_STATUS.waiting }),
});

const STAMP_CACHE = new Map();

function hexRgb(hex) {
    const value = String(hex || '').replace('#', '');
    if (!/^[0-9a-fA-F]{6}$/.test(value)) return [242, 199, 92];
    const n = Number.parseInt(value, 16);
    return [(n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff];
}

function makeCanvas(width, height) {
    if (typeof document === 'undefined') return null;
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    return canvas;
}

// Filled ellipse mask on the texel grid: row-by-row spans rounded to whole
// texels, so the edge is a clean stair, never a partial-alpha fringe.
function ellipseMask(width, height, insetX = 0, insetY = 0) {
    const mask = new Uint8Array(width * height);
    const rx = width / 2 - insetX;
    const ry = height / 2 - insetY;
    if (rx <= 0 || ry <= 0) return mask;
    for (let y = 0; y < height; y++) {
        const yy = (y + 0.5 - height / 2) / ry;
        if (Math.abs(yy) >= 1) continue;
        const half = rx * Math.sqrt(1 - yy * yy);
        const x0 = Math.max(0, Math.round(width / 2 - half));
        const x1 = Math.min(width, Math.round(width / 2 + half));
        for (let x = x0; x < x1; x++) mask[y * width + x] = 1;
    }
    return mask;
}

function setPixel(data, index, rgb, alpha) {
    const offset = index * 4;
    data[offset] = rgb[0];
    data[offset + 1] = rgb[1];
    data[offset + 2] = rgb[2];
    data[offset + 3] = alpha;
}

// Three 80 ms impressions. The low broken arcs sit in the ground plane,
// well inside a status ring. A film on stone leaves only the parted heel.
const BOOT_FRAMES = {
    puddle: [
        ['.#...#.', '..+++..', '..###..'],
        ['..+++++..', '.#.....#.', '.........', '+.......+', '..#####..'],
        ['....+++....', '..+.....+..', '#.........#', '.+.......+.', '...##.##...'],
    ],
    film: [
        ['.+...+.', '..###..', '..---..'],
        ['.......', '.++..#.', '..---..'],
        ['.......', '....+..', '..--...'],
    ],
};

function bootStamp({ kind, frame }) {
    const key = `boot|${kind}|${frame}`;
    const cached = STAMP_CACHE.get(key);
    if (cached) return cached;
    const rows = BOOT_FRAMES[kind][frame];
    const canvas = makeCanvas(rows[0].length, rows.length);
    if (!canvas) return null;
    const ctx = canvas.getContext('2d');
    const image = ctx.createImageData(canvas.width, canvas.height);
    const colors = { '#': ART_RAMPS.snow[1], '+': ART_RAMPS.wetSlate[3], '-': ART_RAMPS.slate[0] };
    for (let y = 0; y < rows.length; y++) {
        for (let x = 0; x < canvas.width; x++) {
            const color = colors[rows[y][x]];
            if (color) setPixel(image.data, y * canvas.width + x, hexRgb(color), [210, 180, 120][frame]);
        }
    }
    ctx.putImageData(image, 0, 0);
    canvas.__cvGroundKey = key;
    STAMP_CACHE.set(key, canvas);
    return canvas;
}

function evenWidth(value) {
    const width = Math.round((Number(value) || 0) / 2) * 2;
    return Math.max(SHADOW_MIN_WIDTH, Math.min(SHADOW_MAX_WIDTH, width));
}

// Contact-shadow width for a body whose content spans `contentWidth` texels.
export function contactShadowWidth(contentWidth) {
    return evenWidth((Number(contentWidth) || 28) * SHADOW_WIDTH_RATIO);
}

// Fourteen widths share their ellipse masks across sun and lamp buckets.
const CONTACT_MASKS = new Map();
function contactMask(w) {
    let mask = CONTACT_MASKS.get(w);
    if (mask) return mask;
    const h = Math.max(5, Math.round(w * SHADOW_ASPECT) | 1);
    const outer = ellipseMask(w, h);
    const core = ellipseMask(w, h, 3, 1.5);
    for (let i = 0; i < outer.length; i++) {
        if (outer[i]) outer[i] = core[i] ? SHADOW_CORE_ALPHA : SHADOW_OUTER_ALPHA;
    }
    mask = { w, h, left: -w / 2, top: -(h >> 1), alpha: outer };
    CONTACT_MASKS.set(w, mask);
    return mask;
}

function residualAlpha(target, base) {
    const alpha = target / 255;
    const contact = base / 255;
    return alpha > contact ? Math.round(255 * (1 - (1 - alpha) / (1 - contact))) : 0;
}

// A 191-alpha lamp over the 188 core would require negative red and
// green, and the 96-alpha tip can even tie the outer course with a different
// colour. Use a width-only contact undercoat for lit bodies. These bytes
// round-trip every winning course in both straight and premultiplied RGBA8.
const LAMP_BASE_ALPHA = 58;
const LAMP_BASE_RGB = [27, 21, 18];
const POINT_RESIDUALS = [];
function pointResidual(contact, trail) {
    // The lamp wins ties. Give contact colours their own two lookup slots.
    const index = trail >= contact ? trail : 256 + contact;
    if (POINT_RESIDUALS[index]) return POINT_RESIDUALS[index];
    const alpha = residualAlpha(Math.max(contact, trail), LAMP_BASE_ALPHA);
    const retained = LAMP_BASE_ALPHA * (1 - alpha / 255);
    const color = trail >= contact ? POINT_CAST_RGB : SHADOW_RGB;
    // Solve (src * alpha + base * retained) / (alpha + retained) = color.
    const rgb = color.map((c, i) => Math.round(c + (c - LAMP_BASE_RGB[i]) * retained / alpha));
    const pixel = { rgb, alpha };
    POINT_RESIDUALS[index] = pixel;
    return pixel;
}

function makeImageData(ctx, width, height) {
    if (typeof ctx.createImageData === 'function') return ctx.createImageData(width, height);
    return { width, height, data: new Uint8ClampedArray(width * height * 4) };
}

// Every pooled lamp cast shares one high-water backing size, seeded above the
// largest trail pointCastSpecFor can ask for (86x46), so a turning or
// lengthening cast rewrites its canvas and GPU texture in place. The cast sits
// at the top left; the rest stays transparent. One scratch image serves them all.
let pointPoolWidth = 88;
let pointPoolHeight = 48;
let pointScratch = null;

function pointScratchImage(ctx) {
    if (pointScratch?.width === pointPoolWidth && pointScratch.height === pointPoolHeight) {
        pointScratch.image.data.fill(0);
    } else {
        pointScratch = {
            width: pointPoolWidth, height: pointPoolHeight,
            image: makeImageData(ctx, pointPoolWidth, pointPoolHeight),
        };
    }
    return pointScratch.image;
}

// Compose directly from the typed courses. The merged API and the pooled
// residual use identical bounds, anchors and strongest-course comparisons.
function paintContact(mask, raster, rgb, slot = null, lampBase = false) {
    const { w, h, left, top, alpha } = mask;
    const minX = raster ? Math.min(left, raster.offsetX) : left;
    const minY = raster ? Math.min(top, raster.offsetY) : top;
    const width = Math.max(left + w, raster ? raster.offsetX + raster.width : 0) - minX;
    const height = Math.max(top + h, raster ? raster.offsetY + raster.height : 0) - minY;
    const canvas = slot?.canvas || makeCanvas(width, height);
    if (!canvas) return null;
    let stride = width;
    if (slot) {
        if (width > pointPoolWidth) pointPoolWidth = Math.ceil(width / 8) * 8;
        if (height > pointPoolHeight) pointPoolHeight = Math.ceil(height / 8) * 8;
        if (canvas.width !== pointPoolWidth) canvas.width = pointPoolWidth;
        if (canvas.height !== pointPoolHeight) canvas.height = pointPoolHeight;
        canvas.__cvContentWidth = width;
        canvas.__cvContentHeight = height;
        stride = pointPoolWidth;
    }
    const ctx = slot ? (slot.ctx ||= canvas.getContext('2d')) : canvas.getContext('2d');
    const image = slot ? pointScratchImage(ctx) : makeImageData(ctx, width, height);
    const data = image.data;
    if (raster) {
        for (let y = 0; y < raster.height; y++) {
            let dst = (raster.offsetY - minY + y) * stride + raster.offsetX - minX;
            let src = y * raster.width;
            for (let x = 0; x < raster.width; x++, dst++, src++) {
                if (raster.alpha[src]) setPixel(data, dst, rgb, raster.alpha[src]);
            }
        }
    }
    for (let y = 0; y < h; y++) {
        let dst = (top - minY + y) * stride + left - minX;
        let src = y * w;
        for (let x = 0; x < w; x++, dst++, src++) {
            if (!alpha[src]) continue;
            const trail = data[dst * 4 + 3];
            if (slot) {
                const pixel = pointResidual(alpha[src], trail);
                setPixel(data, dst, pixel.rgb, pixel.alpha);
            } else if (lampBase) {
                setPixel(data, dst, LAMP_BASE_RGB, LAMP_BASE_ALPHA);
            } else if (trail < alpha[src]) {
                setPixel(data, dst, SHADOW_RGB, alpha[src]);
            }
        }
    }
    // Replaces every backing texel, so a slot's previous cast needs no clear.
    ctx.putImageData(image, 0, 0);
    canvas.__anchorX = -minX;
    canvas.__anchorY = -minY;
    return canvas;
}

// Standalone callers may still ask for a merged lamp stamp. Its lifetime
// follows the supplied raster, independent of the resident ground pass.
const MERGED_POINT_STAMPS = new WeakMap();

export function contactShadowStamp(width, cast = frameCastLighting(), pointCast = null) {
    const w = evenWidth(width);
    if (pointCast) {
        const key = `shadow|${w}|${pointCast.key}`;
        const cached = MERGED_POINT_STAMPS.get(pointCast);
        if (cached?.__cvGroundKey === key) return cached;
        const { canvas: source, offsetX, offsetY } = pointCast;
        if (!source?.__cvPointAlpha) return null;
        const raster = { offsetX, offsetY, width: source.width, height: source.height, alpha: source.__cvPointAlpha };
        const canvas = paintContact(contactMask(w), raster, POINT_CAST_RGB);
        if (!canvas) return null;
        canvas.__cvGroundKey = key;
        MERGED_POINT_STAMPS.set(pointCast, canvas);
        return canvas;
    }
    const trail = villagerCastStamps(w, cast);
    const key = trail.length ? `shadow|${w}|${cast.key}` : `shadow|${w}`;
    const cached = STAMP_CACHE.get(key);
    if (cached) return cached;
    if (trail.length) pruneCastStamps(cast.key);
    const raster = trail.length ? rasterizeCourseAlpha(trail) : null;
    const canvas = paintContact(contactMask(w), raster, cast?.color);
    if (!canvas) return null;
    canvas.__cvGroundKey = key;
    STAMP_CACHE.set(key, canvas);
    return canvas;
}

function lampContactStamp(w) {
    const key = `lamp-base|${w}`;
    const cached = STAMP_CACHE.get(key);
    if (cached) return cached;
    const canvas = paintContact(contactMask(w), null, null, null, true);
    if (!canvas) return null;
    canvas.__cvGroundKey = key;
    STAMP_CACHE.set(key, canvas);
    return canvas;
}

// SD-2 clips the sun trail separately, leaving the whole contact in shade.
function sunTrailStamp(w, cast) {
    const key = `trail|${w}|${cast.key}`;
    const cached = STAMP_CACHE.get(key);
    if (cached) return cached;
    const raster = rasterizeCourseAlpha(villagerCastStamps(w, cast));
    if (!raster) return null;
    pruneCastStamps(cast.key);
    const { width, height, alpha, offsetX, offsetY } = raster;
    const canvas = makeCanvas(width, height);
    if (!canvas) return null;
    const ctx = canvas.getContext('2d');
    const image = makeImageData(ctx, width, height);
    const mask = contactMask(w);
    for (let y = 0; y < height; y++) {
        const my = offsetY + y - mask.top;
        for (let x = 0; x < width; x++) {
            const i = y * width + x;
            if (!alpha[i]) continue;
            const mx = offsetX + x - mask.left;
            const contact = mx >= 0 && mx < w && my >= 0 && my < mask.h ? mask.alpha[my * w + mx] : 0;
            setPixel(image.data, i, cast.color, residualAlpha(alpha[i], contact));
        }
    }
    ctx.putImageData(image, 0, 0);
    canvas.__cvGroundKey = key;
    canvas.__anchorX = -offsetX;
    canvas.__anchorY = -offsetY;
    STAMP_CACHE.set(key, canvas);
    return canvas;
}

const POINT_CAST_POOL_SIZE = 32;
const pointSlots = [];
const pointByKey = new Map();

function pointTrailStamp(spec) {
    const frame = pointCastFrame();
    let slot = pointByKey.get(spec.key);
    if (slot) {
        slot.lastFrame = frame;
        return slot.canvas;
    }
    if (pointSlots.length < POINT_CAST_POOL_SIZE) {
        const canvas = makeCanvas(pointPoolWidth, pointPoolHeight);
        if (!canvas) return null;
        canvas.__cvGroundKey = `pc-slot:${pointSlots.length}`;
        canvas.__cvPageable = false;
        canvas.__cvRevision = 0;
        slot = { canvas, ctx: null };
        pointSlots.push(slot);
    } else {
        for (const candidate of pointSlots) {
            if (candidate.lastFrame < frame && (!slot || candidate.lastFrame < slot.lastFrame)) slot = candidate;
        }
        // First-frame ranking and ties can exceed the previous frame's cap.
        // Never rewrite a canvas referenced by an earlier body in this pass.
        if (!slot) return null;
        pointByKey.delete(slot.key);
    }
    paintContact(contactMask(spec.w), pointCastRaster(spec), POINT_CAST_RGB, slot);
    slot.canvas.__cvRevision++;
    slot.lastFrame = frame;
    slot.key = spec.key;
    pointByKey.set(spec.key, slot);
    return slot.canvas;
}

// Drops the shared ground stamps and the lamp-cast pool. Like
// AgentSprite.releaseSharedCaches it leaves backing stores intact: an
// overlapping renderer may still draw marks that hold them.
export function releaseGroundMarkCaches() {
    STAMP_CACHE.clear();
    pointSlots.length = 0;
    pointByKey.clear();
    pointScratch = null;
}

// Keep only the current sun bucket's trail stamps.
function pruneCastStamps(castKey) {
    for (const [key, canvas] of STAMP_CACHE) {
        if (!/^(?:shadow|trail)\|/.test(key) || key.split('|').length < 3 || key.endsWith(`|${castKey}`)) continue;
        releaseCanvasBackingStore(canvas);
        STAMP_CACHE.delete(key);
    }
}

// A 1-texel ellipse outline in `color`, with a dark keyline course directly
// beneath each lit texel so the ring holds on sunlit grass and pale plaza.
function ringStamp(kind, width, color, alpha = 255, keylineAlpha = KEYLINE_ALPHA) {
    const w = Math.max(8, Math.round((Number(width) || 0) / 2) * 2);
    const key = `${kind}|${w}|${color}|${alpha}|${keylineAlpha}`;
    const cached = STAMP_CACHE.get(key);
    if (cached) return cached;
    const h = Math.max(7, Math.round(w * RING_ASPECT) | 1);
    const canvas = makeCanvas(w, h + 1);
    if (!canvas) return null;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    const image = ctx.createImageData(w, h + 1);
    const inside = ellipseMask(w, h);
    const rgb = hexRgb(color);
    const lit = new Uint8Array(w * (h + 1));
    for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
            const index = y * w + x;
            if (!inside[index]) continue;
            const edge = x === 0 || x === w - 1 || y === 0 || y === h - 1
                || !inside[index - 1] || !inside[index + 1]
                || !inside[index - w] || !inside[index + w];
            if (edge) lit[index] = 1;
        }
    }
    for (let y = 0; y <= h; y++) {
        for (let x = 0; x < w; x++) {
            const index = y * w + x;
            if (lit[index]) {
                setPixel(image.data, index, rgb, alpha);
            } else if (y > 0 && lit[index - w] && !(y < h && inside[index])) {
                setPixel(image.data, index, KEYLINE_RGB, keylineAlpha);
            }
        }
    }
    ctx.putImageData(image, 0, 0);
    canvas.__cvGroundKey = key;
    STAMP_CACHE.set(key, canvas);
    return canvas;
}

export function actionNeededRingColor(status) {
    return ACTION_NEEDED_RING[status] || null;
}

// AgentSprite consumes a falsy gate when a regular arc loses its region slot.
export function routineStatusGate(governor, agent, x, y, nowMs) {
    const status = agent?.status;
    if (status !== AgentStatus.WORKING && status !== AgentStatus.WAITING) return null;
    const stillWork = stillWorkState(agent, nowMs);
    if (!governor && !stillWork) return { draw: true, alpha: 0.78 };
    const gate = admitRoutineStatusArc(governor, status, x, y, stillWork);
    return gate.draw ? gate : null;
}

function routineStatusRing(status) {
    return ROUTINE_STATUS_RING[status] || null;
}

function quantizeRoutineAlpha(alpha) {
    if (!Number.isFinite(alpha)) return 235;
    if (alpha >= 0.65) return 235;
    if (alpha >= 0.35) return 185;
    return 140;
}

// 2-texel Tier-A gold selection ring with a full 1-texel #140e0a outer keyline
// (relaxed 2026-11-23, operator decision). Brighter and bolder than hover.
export function selectedRingStamp(width, outerColor = SELECTED_RING_GOLD, innerColor = SELECTED_RING_GOLD_INNER) {
    const w = Math.max(8, Math.round((Number(width) || 0) / 2) * 2);
    const key = `selected2|${w}|${outerColor}|${innerColor}`;
    const cached = STAMP_CACHE.get(key);
    if (cached) return cached;
    const h = Math.max(7, Math.round(w * RING_ASPECT) | 1);
    const cw = w + 2;
    const ch = h + 2;
    const canvas = makeCanvas(cw, ch);
    if (!canvas) return null;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    const image = ctx.createImageData(cw, ch);
    const inside = ellipseMask(w, h);
    const outerLit = new Uint8Array(w * h);
    const innerLit = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
            const index = y * w + x;
            if (!inside[index]) continue;
            const edge = x === 0 || x === w - 1 || y === 0 || y === h - 1
                || !inside[index - 1] || !inside[index + 1]
                || !inside[index - w] || !inside[index + w];
            if (edge) outerLit[index] = 1;
        }
    }
    for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
            const index = y * w + x;
            if (!inside[index] || outerLit[index]) continue;
            const touchesOuter = (x > 0 && outerLit[index - 1])
                || (x + 1 < w && outerLit[index + 1])
                || (y > 0 && outerLit[index - w])
                || (y + 1 < h && outerLit[index + w]);
            if (touchesOuter) innerLit[index] = 1;
        }
    }
    const outerRgb = hexRgb(outerColor);
    const innerRgb = hexRgb(innerColor);
    const hasOuter = (ex, ey) => ex >= 0 && ex < w && ey >= 0 && ey < h && outerLit[ey * w + ex] === 1;
    const isInside = (ex, ey) => ex >= 0 && ex < w && ey >= 0 && ey < h && inside[ey * w + ex] === 1;
    for (let cy = 0; cy < ch; cy++) {
        const ey = cy - 1;
        for (let cx = 0; cx < cw; cx++) {
            const ex = cx - 1;
            const outIdx = cy * cw + cx;
            if (hasOuter(ex, ey)) {
                setPixel(image.data, outIdx, outerRgb, 255);
            } else if (ex >= 0 && ex < w && ey >= 0 && ey < h && innerLit[ey * w + ex]) {
                setPixel(image.data, outIdx, innerRgb, 255);
            } else if (!isInside(ex, ey) && (hasOuter(ex - 1, ey) || hasOuter(ex + 1, ey) || hasOuter(ex, ey - 1) || hasOuter(ex, ey + 1))) {
                setPixel(image.data, outIdx, KEYLINE_RGB, SELECTED_KEYLINE_ALPHA);
            }
        }
    }
    ctx.putImageData(image, 0, 0);
    canvas.__cvGroundKey = key;
    canvas.__anchorX = Math.floor(cw / 2);
    canvas.__anchorY = Math.floor(ch / 2);
    STAMP_CACHE.set(key, canvas);
    return canvas;
}

// Static ground arcs for routine states (relaxed 2026-11-23, operator
// decision): a sage/emerald split arc under WORKING and an outlined amber
// dashed arc under WAITING, both framed by a 1-texel #140e0a outline.
export function statusArcStamp(kind, width, color, alpha = 235) {
    const w = Math.max(8, Math.round((Number(width) || 0) / 2) * 2);
    const a = Math.max(1, Math.min(255, Math.round(Number(alpha) || 235)));
    const key = `arc|${kind}|${w}|${color}|${a}`;
    const cached = STAMP_CACHE.get(key);
    if (cached) return cached;
    const h = Math.max(7, Math.round(w * RING_ASPECT) | 1);
    const cw = w + 2;
    const ch = h + 2;
    const canvas = makeCanvas(cw, ch);
    if (!canvas) return null;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    const image = ctx.createImageData(cw, ch);
    const inside = ellipseMask(w, h);
    const lit = new Uint8Array(cw * ch);
    const rx = w / 2;
    const ry = h / 2;
    for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
            const index = y * w + x;
            if (!inside[index]) continue;
            const edge = x === 0 || x === w - 1 || y === 0 || y === h - 1
                || !inside[index - 1] || !inside[index + 1]
                || !inside[index - w] || !inside[index + w];
            if (!edge) continue;
            const theta = Math.atan2((y + 0.5 - ry) / ry, (x + 0.5 - rx) / rx);
            let keep = false;
            if (kind === 'working') {
                // Two balanced left/right arcs cradling the boots, open at top/bottom.
                keep = Math.abs(Math.cos(theta)) >= 0.36;
            } else if (kind === 'waiting') {
                // Eight symmetric crisp dashes around the ellipse.
                const sector = Math.floor((((theta + Math.PI) / (2 * Math.PI)) * 16) + 0.5) % 16;
                keep = sector % 2 === 0;
            }
            if (keep) lit[(y + 1) * cw + (x + 1)] = 1;
        }
    }
    const rgb = hexRgb(color);
    const outlineAlpha = Math.min(ROUTINE_KEYLINE_ALPHA, a);
    for (let y = 0; y < ch; y++) {
        for (let x = 0; x < cw; x++) {
            const index = y * cw + x;
            if (lit[index]) {
                setPixel(image.data, index, rgb, a);
            } else {
                const touches = (x > 0 && lit[index - 1])
                    || (x + 1 < cw && lit[index + 1])
                    || (y > 0 && lit[index - cw])
                    || (y + 1 < ch && lit[index + cw]);
                if (touches) setPixel(image.data, index, KEYLINE_RGB, outlineAlpha);
            }
        }
    }
    ctx.putImageData(image, 0, 0);
    canvas.__cvGroundKey = key;
    canvas.__anchorX = Math.floor(cw / 2);
    canvas.__anchorY = Math.floor(ch / 2);
    STAMP_CACHE.set(key, canvas);
    return canvas;
}

// Underfoot 4-point isometric Portal compass sigil for remote peer villagers
// at night: a crisp 1-texel glacier-silver ellipse hugging the contact shadow
// with four foreshortened cardinal compass points (2 px E/W, 1 px N/S) and a
// #140e0a ink keyline so it holds over stone and under moonlight pools.
export function portalCompassStamp(width) {
    const w = Math.max(8, Math.round((Number(width) || 0) / 2) * 2);
    const key = `portal-compass|${w}`;
    const cached = STAMP_CACHE.get(key);
    if (cached) return cached;
    const h = Math.max(7, Math.round(w * RING_ASPECT) | 1);
    const ox = 3;
    const oy = 2;
    const cw = w + ox * 2;
    const ch = h + oy * 2;
    const canvas = makeCanvas(cw, ch);
    if (!canvas) return null;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    const image = ctx.createImageData(cw, ch);
    const inside = ellipseMask(w, h);
    const mark = new Uint8Array(cw * ch);
    for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
            const index = y * w + x;
            if (!inside[index]) continue;
            const edge = x === 0 || x === w - 1 || y === 0 || y === h - 1
                || !inside[index - 1] || !inside[index + 1]
                || !inside[index - w] || !inside[index + w];
            if (edge) mark[(y + oy) * cw + (x + ox)] = 1;
        }
    }
    const setPoint = (px, py) => {
        if (px >= 0 && px < cw && py >= 0 && py < ch) mark[py * cw + px] = 2;
    };
    const mx = cw >> 1;
    const my = ch >> 1;
    // West & East cardinal points (2 texels outward on iso X).
    setPoint(ox - 2, my);
    setPoint(ox - 1, my);
    setPoint(ox, my - 1);
    setPoint(ox, my);
    setPoint(ox, my + 1);
    const rightEdge = ox + w - 1;
    setPoint(rightEdge + 2, my);
    setPoint(rightEdge + 1, my);
    setPoint(rightEdge, my - 1);
    setPoint(rightEdge, my);
    setPoint(rightEdge, my + 1);
    // North & South cardinal points (1 texel outward, foreshortened on iso Y).
    setPoint(mx - 1, oy - 1);
    setPoint(mx, oy - 1);
    setPoint(mx - 2, oy);
    setPoint(mx - 1, oy);
    setPoint(mx, oy);
    setPoint(mx + 1, oy);
    const bottomEdge = oy + h - 1;
    setPoint(mx - 1, bottomEdge + 1);
    setPoint(mx, bottomEdge + 1);
    setPoint(mx - 2, bottomEdge);
    setPoint(mx - 1, bottomEdge);
    setPoint(mx, bottomEdge);
    setPoint(mx + 1, bottomEdge);

    const ringRgb = hexRgb(PORTAL_COMPASS_RING);
    const pointRgb = hexRgb(PORTAL_COMPASS_POINT);
    for (let y = 0; y < ch; y++) {
        for (let x = 0; x < cw; x++) {
            const idx = y * cw + x;
            const kind = mark[idx];
            if (kind === 1) {
                setPixel(image.data, idx, ringRgb, PORTAL_COMPASS_ALPHA);
            } else if (kind === 2) {
                setPixel(image.data, idx, pointRgb, PORTAL_COMPASS_POINT_ALPHA);
            } else {
                const ex = x - ox;
                const ey = y - oy;
                const inEllipse = ex >= 0 && ex < w && ey >= 0 && ey < h && inside[ey * w + ex] === 1;
                const belowLit = y > 0 && mark[idx - cw] > 0;
                const touchesPoint = (x > 0 && mark[idx - 1] === 2)
                    || (x + 1 < cw && mark[idx + 1] === 2)
                    || (y > 0 && mark[idx - cw] === 2)
                    || (y + 1 < ch && mark[idx + cw] === 2);
                if (!inEllipse && (belowLit || touchesPoint)) {
                    setPixel(image.data, idx, KEYLINE_RGB, PORTAL_KEYLINE_ALPHA);
                }
            }
        }
    }
    ctx.putImageData(image, 0, 0);
    canvas.__cvGroundKey = key;
    canvas.__anchorX = mx;
    canvas.__anchorY = my;
    STAMP_CACHE.set(key, canvas);
    return canvas;
}

// The Global Chief of Staff's eight-point starburst: crimson inlay under
// burnished-gold rims. Proportions are fractions of the dais ellipse in one
// quadrant (east ray, valley, diagonal ray, valley, south ray). Every texel
// folds into that quadrant, so the silhouette mirrors on both axes.
const STARBURST_DIAGONAL_REACH = 0.83;
const STARBURST_DIAGONAL_ROW = 0.62;
const STARBURST_FLAT_VALLEY = Object.freeze([0.42, 0.28]);
const STARBURST_UPRIGHT_VALLEY = Object.freeze([0.2, 0.46]);
const STARBURST_RING_REACH = 0.38;
const STARBURST_GLINT = '#fff8e6';

function paintImperialStarburst(w, h, put) {
    const [bronze, gold, bright, gleam] = ART_RAMPS.trimGold.map(hexRgb);
    const [crimson, crimsonLit] = ART_RAMPS.clothCrimson.map(hexRgb);
    const glint = hexRgb(STARBURST_GLINT);
    const cx = w >> 1;
    const cy = h >> 1;
    const rx = w / 2;
    const ry = h / 2;
    // The diagonal tip takes a whole row, then slides along it to its reach.
    const tipY = Math.round(STARBURST_DIAGONAL_ROW * ry);
    const tipX = Math.round(rx * Math.sqrt(STARBURST_DIAGONAL_REACH ** 2 - (tipY / ry) ** 2) - 0.5) + 0.5;
    const flatValley = [STARBURST_FLAT_VALLEY[0] * rx, STARBURST_FLAT_VALLEY[1] * ry];
    const uprightValley = [STARBURST_UPRIGHT_VALLEY[0] * rx, STARBURST_UPRIGHT_VALLEY[1] * ry];
    const outline = [[cx - 0.5, 0], flatValley, [tipX, tipY], uprightValley, [0.5, cy]];
    const inStar = (dx, dy) => {
        const x = Math.abs(dx);
        const y = Math.abs(dy);
        // Two texels per diagonal tip: the plane's 2:1 step, never a loose dot.
        if (y === tipY && x <= tipX && x >= tipX - 1) return true;
        // The last vertex this bearing has passed picks the edge to test.
        let i = 0;
        while (i < 3 && outline[i + 1][0] * y > outline[i + 1][1] * x) i++;
        const [ax, ay] = outline[i];
        const [bx, by] = outline[i + 1];
        return (bx - ax) * (y - ay) - (by - ay) * (x - ax) >= -1e-6;
    };
    const inCore = (dx, dy) => Math.hypot(dx / rx, dy / ry) < STARBURST_RING_REACH;
    const enclosed = (test, dx, dy) => test(dx - 1, dy) && test(dx + 1, dy)
        && test(dx, dy - 1) && test(dx, dy + 1);
    for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
            const dx = x + 0.5 - cx;
            const dy = y - cy;
            // The core stays open: the contact shadow sits inside its ring.
            if (inCore(dx, dy)) {
                if (!enclosed(inCore, dx, dy)) put(x, y, dy > 0 ? bright : bronze);
                continue;
            }
            if (!inStar(dx, dy)) continue;
            // Each ray splits along its spine into a lit and a shaded facet.
            const ax = Math.abs(dx);
            const ay = Math.abs(dy);
            const flat = ay * flatValley[0] < ax * flatValley[1];
            const upright = ay * uprightValley[0] > ax * uprightValley[1];
            const lit = upright ? dx < 0 : flat ? dy <= 0 : (dy < 0) === (ay * tipX > ax * tipY);
            const reach = upright ? ay / cy : flat ? ax / (cx - 0.5) : Math.min(ax / tipX, ay / tipY);
            if (enclosed(inStar, dx, dy)) put(x, y, lit ? crimsonLit : crimson);
            else if (reach === 1 && (upright || flat)) put(x, y, glint);
            else if (reach > 0.86) put(x, y, gleam);
            else put(x, y, lit ? bright : reach < 0.7 ? bronze : gold);
        }
    }
}

const PROJECT_DAIS_COLORS = {
    'pharos-watch': ['#1a3456', '#ffb347', '#ffe19b'],
    hobotnica: ['#693ca1', '#a078ff', '#54deff'],
    'claude-ville': ['#915127', '#ffb347', '#f2c66d'],
};

function paintProjectDais(repo, cx, cy, put, ellipse) {
    const [shadow, rim, tip] = PROJECT_DAIS_COLORS[repo].map(hexRgb);
    // Leave room for the ink and both selection courses, even when the two
    // ellipse heights round to adjacent odd numbers.
    const selectedWidth = cx * 2 + SELECTED_RING_PAD - COS_DAIS_PAD.project;
    const ry = Math.min(cy - 1, (Math.round(selectedWidth * RING_ASPECT) >> 1) - 3);
    const rx = cx - 2;
    const pair = (x, y, color) => {
        put(cx - 1 - x, cy + y, color);
        put(cx + x, cy + y, color);
    };
    if (repo === 'hobotnica') {
        // Two concentric ripples broken by a pair of cyan fork runes.
        ellipse(2, cy - ry, rim, shadow);
        ellipse(Math.round(cx * 0.46), cy - Math.floor(ry / 2), tip, rim);
        for (const side of [-1, 1]) {
            pair(rx - 2, side, tip);
            pair(rx - 3, side, shadow);
            pair(0, side * ry, tip);
        }
        pair(rx - 1, 0, tip);
        pair(rx, 0, rim);
    } else if (repo === 'pharos-watch') {
        // A brass compass rose over a navy rim and two stepped wave crests.
        ellipse(2, cy - ry, shadow, shadow);
        for (let x = 0; x <= rx; x++) {
            const y = Math.round(ry * (1 - x / rx) ** 2);
            pair(x, -y, x === 0 || x === rx ? tip : rim);
            pair(x, y, x === 0 || x === rx ? tip : rim);
        }
        pair(Math.floor(rx / 2), ry - 1, tip);
    } else {
        // A gilt open book with a raised centre seam and compass points.
        const page = Math.round(rx * 0.7);
        const edge = Math.round(ry * 0.6);
        for (let x = 0; x <= page; x++) {
            const rise = Math.round(Math.sin(Math.PI * x / page) * Math.max(1, ry / 4));
            pair(x, -edge + 1 - rise, tip);
            pair(x, edge - rise, shadow);
            pair(x, edge - 1 - rise, rim);
        }
        for (let y = 1 - edge; y <= edge; y++) pair(page, y, shadow);
        pair(0, -ry, rim);
        pair(0, 1 - ry, tip);
        pair(0, ry, rim);
        pair(rx - 1, 0, rim);
        pair(rx, 0, tip);
    }
}

// The nominal ring width includes the crystal tips. Only the ink extends
// one texel past that box, keeping the entire dais inside the selection.
export function cosDaisStamp(scope, width, repoKey = null) {
    const tier = normalizeChiefOfStaffScope(scope);
    if (!tier) return null;
    const w = Math.max(8, Math.round((Number(width) || 0) / 2) * 2);
    const repo = tier === 'project' && Object.hasOwn(PROJECT_DAIS_COLORS, repoKey) ? repoKey : null;
    const key = `cos-dais|${repo || tier}|${w}`;
    const cached = STAMP_CACHE.get(key);
    if (cached) return cached;
    const h = Math.max(7, Math.round(w * RING_ASPECT) | 1);
    const canvas = makeCanvas(w + 2, h + 2);
    if (!canvas) return null;
    const ctx = canvas.getContext('2d');
    const image = makeImageData(ctx, canvas.width, canvas.height);
    const stride = canvas.width;
    const cx = w >> 1;
    const cy = h >> 1;
    const cyan = hexRgb('#54deff');
    const ice = hexRgb('#a6f4ff');
    const silver = hexRgb('#d0e8f8');
    const lit = new Array(stride * canvas.height);
    const put = (x, y, rgb) => {
        if (x >= 0 && x < w && y >= 0 && y < h) lit[(y + 1) * stride + x + 1] = rgb;
    };
    const ellipse = (insetX, insetY, near, far) => {
        const mask = ellipseMask(w, h, insetX, insetY);
        for (let y = 0; y < h; y++) {
            for (let x = 0; x < w; x++) {
                const i = y * w + x;
                if (mask[i] && (!mask[i - 1] || !mask[i + 1] || !mask[i - w] || !mask[i + w])) {
                    put(x, y, y >= cy ? near : far);
                }
            }
        }
    };
    if (repo) {
        paintProjectDais(repo, cx, cy, put, ellipse);
    } else if (tier === 'project') {
        // A square and diamond in the same foreshortened ground plane.
        const sx = Math.round(cx * 0.58);
        const sy = Math.round(cy * 0.62);
        for (let x = 0; x < w; x++) {
            const d = Math.abs(x + 0.5 - cx);
            const dy = Math.round(cy * (1 - (d - 0.5) / (cx - 1)));
            for (const sign of [-1, 1]) {
                if (d < sx) put(x, cy + sign * sy, silver);
                put(x, cy + sign * dy, d < 2 || dy === 0 ? ice : cyan);
            }
        }
        for (let y = cy - sy; y <= cy + sy; y++) {
            put(cx - sx, y, silver);
            put(cx + sx - 1, y, silver);
        }
        ellipse(cx - sx + 1, cy - sy + 1, ice, cyan);
    } else {
        paintImperialStarburst(w, h, put);
    }
    for (let i = 0; i < lit.length; i++) {
        if (lit[i]) setPixel(image.data, i, lit[i], 255);
        else if (lit[i - 1] || lit[i + 1] || lit[i - stride] || lit[i + stride]) {
            setPixel(image.data, i, KEYLINE_RGB, 255);
        }
    }
    ctx.putImageData(image, 0, 0);
    canvas.__cvGroundKey = key;
    canvas.__anchorX = cx + 1;
    canvas.__anchorY = cy + 1;
    STAMP_CACHE.set(key, canvas);
    return canvas;
}

// Which rings a body's ground carries, in paint order (pure, so the priority
// is testable without a canvas). Action-needed rings always win; static
// WORKING split arcs and WAITING dashed arcs sit below them (when admitted by
// MarkGovernor WORKING tier), IDLE carries nothing, and the W7.4 repo course
// stays available for non-idle states without a status mark. A crew colour
// takes the course's place under every state: who a teammate is does not
// change with what it does. At dusk/night remote peer villagers carry the
// Portal compass sigil hugging the shadow. Selection and hover sit outside all of them.
export function groundRingPlan({
    status = null,
    selected = false,
    hovered = false,
    repo = null,
    crew = null,
    routineStatus = true,
    portalNight = false,
    cosScope = null,
} = {}) {
    const plan = [];
    const scope = normalizeChiefOfStaffScope(cosScope);
    const statusColor = actionNeededRingColor(status);
    const routine = routineStatus ? routineStatusRing(status) : null;
    if (scope) plan.push({ kind: 'cosDais', pad: COS_DAIS_PAD[scope] });
    if (portalNight) plan.push({ kind: 'portal', pad: PORTAL_RING_PAD });
    if (crew) plan.push({ kind: 'crew', pad: REPO_RING_PAD, color: crew });
    if (statusColor) {
        plan.push({ kind: 'status', pad: STATUS_RING_PAD, color: statusColor });
    } else if (routine) {
        plan.push({ kind: routine.kind, pad: STATUS_RING_PAD, color: routine.color });
    } else if (repo && !crew && !scope && status !== AgentStatus.IDLE) {
        plan.push({ kind: 'repo', pad: REPO_RING_PAD, color: repo });
    }
    if (selected) plan.push({ kind: 'selected', pad: SELECTED_RING_PAD });
    else if (hovered) plan.push({ kind: 'hover', pad: HOVER_RING_PAD });
    return plan;
}

// Resolves the ground mark set for one body. `x`/`y` is the body's placement
// for this frame (V7 `snapBodyPx`: a whole texel at rest, the backing-pixel
// grid while walking), taken as is so shadow, rings and body never part.
// `owner` (the body) keeps its 2.8 lamp choice between frames. `repo` is the
// admitted repo accent or null, `crew` the teammate's harness hue or null.
// Returns stamps plus top-left positions in world texels; callers paint them
// in order.
export function resolveGroundMarks({
    x,
    y,
    contentWidth,
    status,
    selected = false,
    hovered = false,
    memo = null,
    stillWork = null,
    repo = null,
    crew = null,
    routineStatus = true,
    routineAlpha = null,
    portalNight = false,
    cosScope = null,
    cosRepo = null,
    owner = null,
}) {
    const cx = x;
    const cy = y + GROUND_MARK_FOOT_Y;
    const shadowW = contactShadowWidth(contentWidth);
    // Even a memo hit must rank the body, update lamp hysteresis and
    // silhouettes, claim its pool slot and sample any advancing boot wake.
    const cast = villagerCastLighting(cx, cy);
    const point = pointCastSpecFor(owner, cx, cy, shadowW, cast);
    const trail = point && pointTrailStamp(point);
    const clipTrail = cast?.clip === true && !point;
    const moving = owner?.moving;
    const wake = moving && bootWakeFor(owner);
    stillWork ??= status === AgentStatus.WORKING && stillWorkState(owner?.agent, Date.now());
    const arcAlpha = stillWork ? Math.round(0.78 * 255) : quantizeRoutineAlpha(routineAlpha);
    if (stillWork) routineStatus = true;
    const previous = owner?._groundMarks;
    if (memo && previous?.length && memo.x === x && memo.y === y && memo.contentWidth === contentWidth
        && memo.status === status && memo.selected === selected && memo.hovered === hovered && memo.repo === repo && memo.crew === crew
        && memo.routineStatus === routineStatus && memo.arcAlpha === arcAlpha && memo.portalNight === portalNight && memo.moving === moving
        && memo.cosScope === cosScope && memo.cosRepo === cosRepo && memo.castKey === cast?.key && memo.clipTrail === clipTrail
        && memo.trail === trail && memo.revision === trail?.__cvRevision
        && memo.wake === wake && memo.wakeFrame === wake?.frame
        && previous[0].stamp.width && (!clipTrail || previous[1]?.stamp.width)) return previous;
    if (memo) {
        memo.x = x;
        memo.y = y;
        memo.contentWidth = contentWidth;
        memo.status = status;
        memo.selected = selected;
        memo.hovered = hovered;
        memo.repo = repo;
        memo.crew = crew;
        memo.routineStatus = routineStatus;
        memo.arcAlpha = arcAlpha;
        memo.portalNight = portalNight;
        memo.cosScope = cosScope;
        memo.cosRepo = cosRepo;
        memo.moving = moving;
        memo.castKey = cast?.key;
        memo.clipTrail = clipTrail;
        memo.trail = trail;
        memo.revision = trail?.__cvRevision;
        memo.wake = wake;
        memo.wakeFrame = wake?.frame;
    }
    const marks = [];
    const push = (stamp, kind, sunCast = false) => {
        if (!stamp) return;
        marks.push({
            kind,
            stamp,
            x: cx - (stamp.__anchorX ?? Math.floor(stamp.width / 2)),
            y: cy - (stamp.__anchorY ?? Math.floor(stamp.height / 2)),
            sunCast,
            pageable: stamp.__cvPageable !== false,
        });
    };
    push(trail ? lampContactStamp(shadowW) : contactShadowStamp(shadowW, clipTrail ? cast.base : cast, null), 'shadow');
    if (trail) push(trail, 'cast');
    else if (clipTrail) push(sunTrailStamp(shadowW, cast), 'cast', true);
    if (wake) {
        const stamp = bootStamp(wake);
        if (stamp) marks.push({ kind: 'boot', stamp, x: wake.x - (stamp.width >> 1), y: wake.y - (stamp.height >> 1) });
    }
    for (const ring of groundRingPlan({ status, selected, hovered, repo, crew, routineStatus, portalNight, cosScope })) {
        const width = shadowW + ring.pad;
        if (ring.kind === 'cosDais') {
            push(cosDaisStamp(cosScope, width, cosRepo), ring.kind);
        } else if (ring.kind === 'portal') {
            push(portalCompassStamp(width), 'portal');
        } else if (ring.kind === 'repo') {
            push(ringStamp('repo', width, ring.color, REPO_RING_ALPHA, REPO_KEYLINE_ALPHA), 'repo');
        } else if (ring.kind === 'status' || ring.kind === 'crew') {
            push(ringStamp(ring.kind, width, ring.color), ring.kind);
        } else if (ring.kind === 'working' || ring.kind === 'waiting') {
            push(statusArcStamp(ring.kind, width, ring.color, arcAlpha), ring.kind);
        } else if (ring.kind === 'selected') {
            push(selectedRingStamp(width), 'selected');
        } else {
            push(ringStamp('hover', width, HOVER_RING_COLOR, HOVER_RING_ALPHA), 'hover');
        }
    }
    return marks;
}

// Texels from the feet anchor down to the lowest row of the ground marks
// resolveGroundMarks would lay out (contact core or ring; the raking-light
// trail is a cast, not a mark), so labels under the feet can clear them.
export function groundMarkDepth({
    contentWidth,
    status = null,
    selected = false,
    hovered = false,
    repo = null,
    crew = null,
    routineStatus = true,
    portalNight = false,
    cosScope = null,
} = {}) {
    const shadowW = contactShadowWidth(contentWidth);
    const shadowH = Math.max(5, Math.round(evenWidth(shadowW) * SHADOW_ASPECT) | 1);
    let depth = Math.ceil(shadowH / 2);
    for (const ring of groundRingPlan({ status, selected, hovered, repo, crew, routineStatus, portalNight, cosScope })) {
        const w = Math.max(8, Math.round((shadowW + ring.pad) / 2) * 2);
        const h = Math.max(7, Math.round(w * RING_ASPECT) | 1);
        const extra = ring.kind === 'portal' ? 4
            : (ring.kind === 'cosDais' || ring.kind === 'selected' || ring.kind === 'working' || ring.kind === 'waiting') ? 2 : 1;
        depth = Math.max(depth, Math.ceil((h + extra) / 2));
    }
    return GROUND_MARK_FOOT_Y + depth;
}

export function drawGroundMarks(ctx, marks) {
    if (!ctx || !marks?.length) return;
    for (const { stamp, x, y } of marks) {
        // A pooled lamp cast fills only the top left of its backing store.
        const w = stamp.__cvContentWidth;
        const h = stamp.__cvContentHeight;
        if (w && h) ctx.drawImage(stamp, 0, 0, w, h, x, y, w, h);
        else ctx.drawImage(stamp, x, y);
    }
}

// Selected-agent chevron: a 9x6 downward marker floating above the head on
// the art-pixel grid. Two texels per pixel with a 1-texel dark halo below zoom
// 1.75 so it survives the overview; one texel at detail zoom (widened
// 2026-11-23, operator decision).
export const CHEVRON_ROWS = Object.freeze([
    'ooooooooo',
    'ohhhhhhho',
    '.ogggggo.',
    '..ogggo..',
    '...ogo...',
    '....o....',
]);
const CHEVRON_GAP = 2;

function selectionChevronUnit(zoom) {
    return (Number(zoom) || 1) < 1.75 ? 2 : 1;
}

export function selectionChevronClearance(zoom) {
    const unit = selectionChevronUnit(zoom);
    return (CHEVRON_ROWS.length + CHEVRON_GAP) * unit + (unit > 1 ? 1 : 0);
}

export function drawSelectionChevron(ctx, x, headTopY, zoom, lift = 0, colors = {}) {
    if (!ctx || !Number.isFinite(headTopY)) return;
    const unit = selectionChevronUnit(zoom);
    const gold = colors.gold || SELECTED_RING_GOLD_INNER;
    const goldHi = colors.goldHi || SELECTED_RING_GOLD;
    const ink = colors.ink || '#140e0a';
    const halfCols = Math.floor(CHEVRON_ROWS[0].length / 2);
    const left = Math.round(x) - halfCols * unit;
    const top = Math.round(headTopY) - (CHEVRON_ROWS.length + CHEVRON_GAP) * unit - Math.round(lift) * unit;
    ctx.save();
    if (unit > 1) {
        // 1-world-texel dark halo below zoom 1.75 so the chevron pops at overview zoom.
        ctx.fillStyle = ink;
        for (let row = 0; row < CHEVRON_ROWS.length; row++) {
            const line = CHEVRON_ROWS[row];
            for (let col = 0; col < line.length; col++) {
                if (line[col] === '.') continue;
                ctx.fillRect(left + col * unit - 1, top + row * unit - 1, unit + 2, unit + 2);
            }
        }
    }
    for (let row = 0; row < CHEVRON_ROWS.length; row++) {
        const line = CHEVRON_ROWS[row];
        for (let col = 0; col < line.length; col++) {
            const cell = line[col];
            if (cell === '.') continue;
            ctx.fillStyle = cell === 'o' ? ink : cell === 'h' ? goldHi : gold;
            ctx.fillRect(left + col * unit, top + row * unit, unit, unit);
        }
    }
    ctx.restore();
}
