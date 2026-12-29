// Canvas reads the same authored cumulus lobes and wind drift as the resident
// shaders. The coast mask keeps both the field and the lone cloud off the sea.

import { releaseCanvasBackingStore } from './CanvasBudget.js';
import { BAYER4 } from '../../domain/utils/ColorMath.js';
import {
    cloudNoiseIntAt,
    CLOUD_INT_CONSTANTS,
    cloudCoveredShare,
    cumulusCount,
    CLOUD_FIELD_PERIOD,
    cloudPlaneScale,
    CLOUD_TILE_SIZE,
    CLOUD_TILE_WORLD_SCALE,
} from './gpu/GpuWorldPolicy.js';
import { cloudThreshold, cloudTile } from './gpu/GpuFrameState.js';
import { baseWindX, cloudCourseDrift, cloudDriftSpeed } from './Wind.js';
import { MAP_SIZE, TILE_HEIGHT, TILE_WIDTH } from '../../config/constants.js';
import { lookStrength } from './LookStrengths.js';

// The sea field repeats after both octaves wrap. Its world bounds depend
// on the plane scale, independently of the authored land stamps.
export function cloudPlane() {
    const strength = Math.max(0, Math.min(1, Number(lookStrength('sea1')) || 0));
    const [sx, sy] = cloudPlaneScale(strength);
    const [width, height] = strength > 0 ? CLOUD_INT_CONSTANTS.planePeriod : [CLOUD_FIELD_PERIOD, CLOUD_FIELD_PERIOD];
    return { on: strength > 0, strength, sx, sy, width, height };
}

// W6.3 — the lone fair-weather cumulus. On a fair sky (the field casts no
// courses) an AmbientEvents `lone-cloud` slot sends one soft patch across
// the island at the knot wind's cloud speed (clear: ~5.5 world
// px/s), from a seeded point over the island. It forms and dissolves in
// three held radius steps (0.55, 0.8, 1 of LONE_CLOUD_RADIUS, 8 s each) and
// is nothing outside its slot; the event holds under reduced motion, so the
// static frame is a clear island.
export const LONE_CLOUD_RADIUS = 440;
const LONE_CLOUD_STEP_MS = 8000;

function fract(value) {
    return value - Math.floor(value);
}

export function createLoneCloudPose() {
    return { active: false, x: 0, y: 0, fieldX: 0, fieldY: 0, radius: 0 };
}

/** The lone cloud's pose at `nowMs` (the event's own wall clock), or inactive. */
export function loneCloudPose(event, nowMs, weather, out = createLoneCloudPose()) {
    out.active = false;
    if (!event || event.kind !== 'lone-cloud') return out;
    const span = event.endMs - event.startMs;
    const elapsed = Number(nowMs) - event.startMs;
    if (!(span > 0) || !(elapsed >= 0) || elapsed >= span) return out;
    const base = baseWindX(weather);
    const speed = cloudDriftSpeed(base);
    const seed = Number(event.seed) || 0;
    const tileX = 10 + 20 * seed;
    const tileY = 10 + 20 * fract(seed * 7.31);
    const t = (elapsed - span / 2) / 1000;
    out.x = (tileX - tileY) * TILE_WIDTH / 2 + (base < 0 ? -1 : 1) * speed * t;
    out.y = (tileX + tileY) * TILE_HEIGHT / 2 + (speed / 3) * t;
    const edge = Math.min(elapsed, span - elapsed);
    out.radius = Math.round(LONE_CLOUD_RADIUS * (edge < LONE_CLOUD_STEP_MS ? 0.55 : edge < LONE_CLOUD_STEP_MS * 2 ? 0.8 : 1));
    out.fieldX = Math.floor(fract(seed * 13.7) * CLOUD_FIELD_PERIOD);
    out.fieldY = Math.floor(fract(seed * 29.3) * CLOUD_FIELD_PERIOD);
    out.active = true;
    return out;
}

let _loneCanvas = null;
let _loneKey = '';

function loneCanvas(pose) {
    const key = pose.radius;
    if (_loneCanvas && key === _loneKey) return _loneCanvas;
    const scale = pose.radius / 120;
    const halfX = Math.ceil(175 * scale / WORLD_PX_PER_TEXEL);
    const halfY = Math.ceil(60 * scale / WORLD_PX_PER_TEXEL);
    _loneCanvas = stampCanvas(_loneCanvas, halfX * 2, halfY * 2, (x, y) =>
        stampCourse(2100 + (x - halfX) * 2 / scale, 1000 + (y - halfY) * 2 / scale, 4, true, x, y));
    _loneKey = key;
    return _loneCanvas;
}

const WORLD_PX_PER_TEXEL = 2;
let _values = null;
function sample(values, u, v) {
    const size = CLOUD_TILE_SIZE;
    const x = u - 0.5;
    const y = v - 0.5;
    const x0 = Math.floor(x);
    const y0 = Math.floor(y);
    const tx = x - x0;
    const ty = y - y0;
    const at = (xi, yi) => values[(((yi % size) + size) % size) * size + (((xi % size) + size) % size)];
    const top = at(x0, y0) + (at(x0 + 1, y0) - at(x0, y0)) * tx;
    const bottom = at(x0, y0 + 1) + (at(x0 + 1, y0 + 1) - at(x0, y0 + 1)) * tx;
    return top + (bottom - top) * ty;
}

let _coursePattern = null;
let _courseMatrix = null;
let _courseCanvas = null;
let _courseKey = '';

function stampCourse(x, y, count, lone, bx, by) {
    const { data } = cloudTile();
    const u = fract(x / 3200) * CLOUD_TILE_SIZE, v = fract(y / 1280) * CLOUD_TILE_SIZE;
    const index = (cx, cy) => 4 * ((cy & 255) * 256 + (cx & 255));
    const id = data[index(Math.floor(u), Math.floor(v)) + 1];
    if (!id || (lone ? id !== 4 : id > count)) return 0;
    const x0 = Math.floor(u - 0.5), y0 = Math.floor(v - 0.5);
    const dx = u - 0.5 - x0, dy = v - 0.5 - y0;
    const top = data[index(x0, y0) + 2] * (1 - dx) + data[index(x0 + 1, y0) + 2] * dx;
    const bottom = data[index(x0, y0 + 1) + 2] * (1 - dx) + data[index(x0 + 1, y0 + 1) + 2] * dx;
    const dist = (top + (bottom - top) * dy) / 128 + (BAYER4[(by & 3) * 4 + (bx & 3)] / 16 - 0.5) * 0.08;
    return dist <= 0.55 ? 2 : dist <= 1 ? 1 : 0;
}

// Bake the full-strength courses once. Interpolating a multiply layer
// with globalAlpha scales the darkening exactly, including at twilight.
function stampCanvas(previous, w, h, sample) {
    const canvas = previous || document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d'), image = ctx.createImageData(w, h);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 4, value = Math.round(255 * (1 - 0.08 * sample(x, y)));
        image.data[i] = image.data[i + 1] = image.data[i + 2] = value;
        image.data[i + 3] = 255;
    }
    ctx.putImageData(image, 0, 0);
    return canvas;
}

function courseCanvas(covered) {
    const n = cumulusCount(covered);
    if (_courseCanvas && n === _courseKey) return _courseCanvas;
    _coursePattern = null;
    _courseCanvas = stampCanvas(_courseCanvas, 1600, 640, (x, y) =>
        stampCourse(x * 2 + 1, y * 2 + 1, n, false, x, y));
    _courseKey = n;
    return _courseCanvas;
}

const coastClips = new WeakMap();
function cloudLandClip(bake) {
    const fields = bake?.waterFields;
    if (!fields) return null;
    if (coastClips.has(fields)) return coastClips.get(fields);
    const path = new Path2D();
    for (let r = 0; r < fields.rows; r++) {
        const y = fields.y + r * 2;
        let start = null;
        for (let c = 0; c <= fields.cols; c++) {
            const x = fields.x + c * 2, cell = r * fields.cols + c;
            const u = (y + 1) / TILE_HEIGHT + (x + 1) / TILE_WIDTH, v = (y + 1) / TILE_HEIGHT - (x + 1) / TILE_WIDTH;
            const flags = fields.coastField[cell * 2 + 1];
            const inside = c < fields.cols && !(flags & 16) && (u >= -0.5 && v >= -0.5 && Math.max(u,v) < MAP_SIZE - 0.5
                || bake.coast.outer[cell] && bake.coast.depth[cell] <= 0);
            if (inside && start === null) start = x;
            if (!inside && start !== null) { path.rect(start, y, x - start, 2); start = null; }
        }
    }
    coastClips.set(fields, path);
    return path;
}

// Match the wrapped float32 plane drift uploaded by resolveAtmosphereCourses.
function planeDrift(timeMs, weather, plane) {
    const drift = cloudCourseDrift(timeMs, weather);
    const wrap = v => Math.fround(((v % CLOUD_FIELD_PERIOD) + CLOUD_FIELD_PERIOD) % CLOUD_FIELD_PERIOD);
    return { x: wrap(-drift.x * plane.sx), y: wrap(-drift.y * plane.sy) };
}

/** Whole world-pixel offset for callers translating a pre-baked pattern. */
export function cloudCourseOffset(timeMs, weather, reducedMotion = false) {
    const plane = cloudPlane();
    const drift = planeDrift(reducedMotion ? null : (Number(timeMs) || 0), weather, plane);
    return { x: Math.round(drift.x / plane.sx) % plane.width, y: Math.round(drift.y / plane.sy) % plane.height };
}

/** The paw ruffle reads the single LINEAR texture, independently of sea shade. */
export function cloudTileSample(u, v) {
    if (!_values) {
        const { data } = cloudTile();
        _values = new Float32Array(CLOUD_TILE_SIZE * CLOUD_TILE_SIZE);
        for (let i = 0; i < _values.length; i++) _values[i] = data[i * 4] / 255;
    }
    return sample(_values, u, v);
}

const CLOUD_MAX = 255 * 65536;

// A bilinear step travels at most 1/4 texel along one axis. The second
// octave is slower and dimmer, and max() preserves the larger slope bound.
// Include the wrap edges and one byte of slack for fixed-point rounding.
let _maxStep = 0;
function maxCloudStep(data) {
    if (_maxStep) return _maxStep;
    let delta = 0;
    for (let y = 0; y < CLOUD_TILE_SIZE; y++) for (let x = 0; x < CLOUD_TILE_SIZE; x++) {
        const n = data[4 * (y * CLOUD_TILE_SIZE + x)];
        const right = data[4 * (y * CLOUD_TILE_SIZE + (x + 1) % CLOUD_TILE_SIZE)];
        const down = data[4 * (((y + 1) % CLOUD_TILE_SIZE) * CLOUD_TILE_SIZE + x)];
        delta = Math.max(delta, Math.abs(n - right), Math.abs(n - down));
    }
    _maxStep = (delta + 1) / (255 * CLOUD_TILE_WORLD_SCALE);
    return _maxStep;
}

// The sea branch of cloudSeamField. Bayer order stays anchored to the
// world cell even as the noise drifts through a fractional plane offset.
function seaSeamAt(data, x, y, dx, dy, n, rim, core) {
    if (Math.min(Math.abs(n - rim), Math.abs(n - core), n) > 0.03) return n;
    const n0 = Math.floor(Math.fround(Math.fround(n * CLOUD_MAX) + 0.5));
    const slope = Math.max(Math.abs(cloudNoiseIntAt(data, x + 1, y, dx, dy, true) - n0),
        Math.abs(cloudNoiseIntAt(data, x, y + 1, dx, dy, true) - n0));
    const order = BAYER4[(y & 3) * 4 + (x & 3)] - 8;
    return Math.fround((n0 + Math.trunc(order * slope / 8)) / CLOUD_MAX);
}

let _sunlit = null;
/**
 * Sample a visible world rect at one pixel per cell. A full plane period
 * would allocate 80 million cells. The offset places this bounded mask in
 * world space for both the Canvas pattern and CPU water marks. Pass a null
 * clock to hold drift. Without a rect, return a static origin patch for
 * callers that translate the pattern themselves.
 */
export function cloudSunlitTile(covered, rect = null, timeMs = null, weather = null) {
    const plane = cloudPlane();
    const share = Math.max(0, Math.min(1, covered));
    const canvas = _sunlit?.canvas || document.createElement('canvas');
    if (!share) {
        const key = plane.on ? 'clear' : 'off';
        if (_sunlit?.key === key) return _sunlit;
        canvas.width = canvas.height = 1;
        if (plane.on) canvas.getContext('2d').fillRect(0, 0, 1, 1);
        _sunlit = { key, mask: Uint8Array.of(Number(plane.on)), canvas, size: 1, width: 1, height: 1, texel: 1, offset: { x: 0, y: 0 } };
        return _sunlit;
    }
    const span = CLOUD_TILE_SIZE * CLOUD_TILE_WORLD_SCALE;
    const { x0, y0, w: width, h: height } = rect ?? { x0: 0, y0: 0, w: span / plane.sx, h: span / plane.sy };
    const { x: dx, y: dy } = rect ? planeDrift(timeMs, weather, plane) : { x: 0, y: 0 };
    const rim = cloudThreshold(share);
    const core = plane.on ? cloudThreshold(share * 0.55) : 0;
    const sunlit = plane.on ? 0 : cloudThreshold(1 - share * 0.8);
    const key = [plane.on, rim, core, sunlit, dx, dy, x0, y0, width, height].join('|');
    if (_sunlit?.key === key) return _sunlit;
    const { data } = cloudTile();
    const mask = new Uint8Array(width * height);
    const sameSize = _sunlit?.width === width && _sunlit?.height === height;
    if (canvas.width !== width) canvas.width = width;
    if (canvas.height !== height) canvas.height = height;
    const ctx = canvas.getContext('2d');
    const image = (sameSize && _sunlit.image) || ctx.createImageData(width, height);
    const step = maxCloudStep(data);
    const threshold = plane.on ? rim : sunlit;
    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width;) {
            const n = Math.fround(cloudNoiseIntAt(data, x0 + x, y0 + y, dx, dy, plane.on) / CLOUD_MAX);
            // Skip only cells that cannot reach the threshold, reserving
            // the last step for the seam's one-cell Bayer displacement.
            const run = Math.floor(Math.abs(n - threshold) / step);
            const end = Math.min(width, x + Math.max(1, run));
            const m = plane.on ? (run ? n : seaSeamAt(data, x0 + x, y0 + y, dx, dy, n, rim, core))
                : Math.min(n, Math.fround(rim - 0.001));
            const lit = Number(m < threshold);
            for (; x < end; x++) {
                const i = y * width + x;
                mask[i] = lit;
                image.data[i * 4 + 3] = lit * 255;
            }
        }
    }
    ctx.putImageData(image, 0, 0);
    _sunlit = { key, mask, canvas, image, size: width, width, height, texel: 1, offset: { x: -x0, y: -y0 } };
    return _sunlit;
}

/** Draw the authored courses inside the visible land and inland-water mask. */
export function drawCloudShadowCourses(ctx, { atmosphere = null, region = null, coast = null, timeMs = 0, reducedMotion = false, lone = null } = {}) {
    const grade = atmosphere?.lightGrade;
    const strength = Math.max(0, Math.min(1, Number(grade?.cloudShadow) || 0));
    if (strength <= 0.02 || !region || region.length < 3 || typeof document === 'undefined') return false;
    const cover = Math.max(0, Math.min(1, Number(atmosphere?.weather?.cloudCover) || 0));
    const covered = cloudCoveredShare(cover);
    const mask = cloudLandClip(coast);
    if (!mask) return false;
    if (covered <= 0) {
        if (reducedMotion) return false;
        ctx.save();
        ctx.clip(mask);
        const drawn = drawLoneCloud(ctx, region, lone, strength);
        ctx.restore();
        return drawn;
    }
    const tile = courseCanvas(covered);
    const pattern = _coursePattern ||= ctx.createPattern(tile, 'repeat');
    if (!pattern) return false;
    const drift = cloudCourseDrift(reducedMotion ? null : timeMs, atmosphere?.weather);
    if (pattern.setTransform) {
        const matrix = _courseMatrix ||= new DOMMatrix();
        matrix.a = matrix.d = WORLD_PX_PER_TEXEL;
        matrix.e = Math.round(drift.x);
        matrix.f = Math.round(drift.y);
        pattern.setTransform(matrix);
    }
    ctx.save();
    ctx.clip(mask);
    ctx.imageSmoothingEnabled = false;
    ctx.beginPath();
    ctx.moveTo(region[0].x, region[0].y);
    for (let index = 1; index < region.length; index++) ctx.lineTo(region[index].x, region[index].y);
    ctx.closePath();
    ctx.globalCompositeOperation = 'multiply';
    ctx.globalAlpha = strength;
    ctx.fillStyle = pattern;
    ctx.fill();
    ctx.restore();
    return true;
}

function drawLoneCloud(ctx, region, lone, strength) {
    if (!lone?.active || !(lone.radius > 0)) return false;
    const tile = loneCanvas(lone);
    const extent = tile.width * WORLD_PX_PER_TEXEL;
    const extentY = tile.height * WORLD_PX_PER_TEXEL;
    ctx.save();
    ctx.imageSmoothingEnabled = false;
    ctx.beginPath();
    ctx.moveTo(region[0].x, region[0].y);
    for (let index = 1; index < region.length; index++) ctx.lineTo(region[index].x, region[index].y);
    ctx.closePath();
    ctx.clip();
    ctx.globalCompositeOperation = 'multiply';
    ctx.globalAlpha = strength;
    ctx.drawImage(tile, Math.round(lone.x - extent / 2), Math.round(lone.y - extentY / 2), extent, extentY);
    ctx.restore();
    return true;
}

export function releaseCloudShadowCourses() {
    for (const canvas of [_courseCanvas, _loneCanvas, _sunlit?.canvas]) releaseCanvasBackingStore(canvas);
    _courseCanvas = _loneCanvas = _sunlit = _coursePattern = _courseMatrix = null;
}
