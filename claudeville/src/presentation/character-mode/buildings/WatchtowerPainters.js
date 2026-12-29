import { BAYER4 as PHAROS_BAYER4 } from '../../../domain/utils/ColorMath.js';
import { PixelStampCache } from '../EffectStamps.js';
import { fireBreath } from '../LightSourceRegistry.js';
import { ART_RAMPS } from '../../../config/artPalette.js';

// NE W4-L — the Pharos keeps a light characteristic instead of a beam.
// A horizontal beam at lantern height seen in 2:1 orthographic iso has no
// readable heading (toward the camera it projects straight down, like a
// shaft into the ground), so the turning lens shows itself the way a real
// light does from shore: a flash in the glass as a panel passes the viewer.
// Clock: Fl 6 s (one 840 ms pass per 6.02 s). While a working visitor keeps
// the watch (the building's own work signal, V8): Fl(2) 6 s (second pass at
// step 9, 420 ms dark between the pair). Reduced motion: steady lamp (0).
export const PHAROS_FLASH_STEP_MS = 140;

export const PHAROS_FLASH_PERIOD_STEPS = 43; // 6.02 s (Fl 6 s)

const PHAROS_FLASH_PASS = Object.freeze([1, 2, 3, 3, 2, 1]);

// A verified checks pass plays the characteristic once, even in daylight.
export function checksFlashCourseAt(elapsedMs) {
    return PHAROS_FLASH_PASS[Math.floor(elapsedMs / PHAROS_FLASH_STEP_MS)] || 0;
}

const PHAROS_FLASH_SECOND_PASS_AT = 9; // 420 ms dark between the pair

const PHAROS_FLARE_HALF = Object.freeze([0, 8, 24, 44]);

const PHAROS_SPIKE_HALF = Object.freeze([0, 0, 4, 7]);

/**
 * Stepped Pharos light characteristic course (0..3) at `ms` on the motion
 * clock: Fl 6 s at rest, Fl(2) 6 s while watched. Reduced motion
 * (`motionScale <= 0`) returns 0 (steady lamp, no flash and no flare).
 */
export function pharosFlashCourseAt(ms, watched = false, motionScale = 1) {
    if (!(Number(motionScale) > 0)) return 0;
    const step = Math.floor(Math.max(0, Number(ms) || 0) / PHAROS_FLASH_STEP_MS) % PHAROS_FLASH_PERIOD_STEPS;
    if (step < PHAROS_FLASH_PASS.length) return PHAROS_FLASH_PASS[step];
    const second = step - PHAROS_FLASH_SECOND_PASS_AT;
    if (watched && second >= 0 && second < PHAROS_FLASH_PASS.length) return PHAROS_FLASH_PASS[second];
    return 0;
}

export function drawPharosLamp(ctx, beacon) {
    const ms = this._partClockMs();
    const motionScale = this.motionScale ?? 1;
    const breath = fireBreath(ms, 'fire:watchtower', motionScale);
    const flash = pharosFlashCourseAt(ms, this._lighthouseWatched(), motionScale);
    const ox = Math.round(beacon.x);
    const oy = Math.round(beacon.y);
    const [, , , rim, mid, hot, core] = ART_RAMPS.beaconFire;
    const course = breath < 0.9 ? -1 : breath < 0.98 ? 0 : 1;

    ctx.save();
    ctx.globalCompositeOperation = 'source-over';
    // Outer halo courses use 4x4 Bayer dithering so the slate roof and
    // gallery railings stay crisp underneath; inner courses fill solid.
    this._fillDitheredCircle(ctx, ox, oy, 28 + course, 8, 0.12 + 0.02 * flash, rim);
    this._fillDitheredCircle(ctx, ox, oy, 18 + course + flash, 12, 0.2 + 0.03 * flash, mid);
    for (const [radius, alpha, color] of [
        [10 + course + flash, 0.32 + 0.06 * flash, hot],
        [5 + (flash >= 2 ? 1 : 0), 0.5 + 0.15 * flash, core],
    ]) {
        ctx.globalAlpha = alpha;
        ctx.fillStyle = color;
        this._fillPixelCircle(ctx, ox, oy, radius);
    }
    if (flash >= 1) drawPharosFlare(this, ctx, { x: ox, y: oy }, flash);
    ctx.restore();
}

// The beam edge-on at lamp height: one core row and two shorter rows,
// ordered-dithered out to the tips in four coverage courses, plus a short
// vertical spike. Strictly horizontal at lamp height (never descends over
// the masonry below the gallery); fog lengthens it.
function drawPharosFlare(sprite, ctx, beacon, flash) {
    const fog = Math.max(0, Math.min(1, Number(sprite.atmosphereState?.weather?.fog) || 0));
    const reach = Math.round(PHAROS_FLARE_HALF[flash] * (1 + 1.5 * fog));
    const ox = Math.round(beacon.x);
    const oy = Math.round(beacon.y);
    const rows = [
        [0, reach, ART_RAMPS.beaconFire[6], 0.95],
        [-1, Math.round(reach * 0.45), ART_RAMPS.beaconFire[5], 0.55],
        [1, Math.round(reach * 0.45), ART_RAMPS.beaconFire[5], 0.55],
    ];
    for (const [dy, half, color, alpha] of rows) {
        if (half <= 0) continue;
        ctx.globalAlpha = alpha;
        ctx.fillStyle = color;
        const y = oy + dy;
        for (let dx = -half; dx <= half; dx++) {
            const t = Math.abs(dx) / half;
            const coverage = t < 0.4 ? 1 : t < 0.65 ? 0.75 : t < 0.85 ? 0.5 : 0.25;
            const x = ox + dx;
            if (coverage > (PHAROS_BAYER4[(y & 3) * 4 + (x & 3)] + 0.5) / 16) ctx.fillRect(x, y, 1, 1);
        }
    }
    // A short vertical spike makes the core a four-point glint.
    const spike = PHAROS_SPIKE_HALF[flash];
    ctx.globalAlpha = 0.8;
    ctx.fillStyle = ART_RAMPS.beaconFire[6];
    for (let dy = -spike; dy <= spike; dy++) {
        if (dy === 0 || (Math.abs(dy) > spike - 1 && ((ox + oy + dy) & 1))) continue;
        ctx.fillRect(ox, oy + dy, 1, 1);
    }
}

const haloStamps = new PixelStampCache(128);

export function clearWatchtowerHaloStamps() {
    haloStamps.clear();
}

// Whole-texel Bayer-dithered circle anchored to the world texel grid so it
// never swims during camera pans and preserves crisp sprite detail beneath.
export function fillDitheredCircle(ctx, ox, oy, radius, share, alpha, color) {
    if (!(radius > 0) || !(share > 0) || !(alpha > 0)) return;
    ctx.globalAlpha = alpha;
    ctx.fillStyle = color;
    // Bayer entries are integers 0..15, so a strict comparison rounds
    // fractional shares up. Alpha belongs to the blit, never the key.
    const coverage = Math.min(16, Math.ceil(share));
    const key = `${coverage}|${ox & 3}|${oy & 3}|${color}`;
    const size = 2 * radius + 1;
    haloStamps.draw(ctx, key, ox - radius, oy - radius, size, size, (out, x, y) => {
        out.fillStyle = color;
        paintHalo(out, x + radius, y + radius, radius, coverage, ox, oy);
    });
}

function paintHalo(ctx, cx, cy, radius, share, ox, oy) {
    const r2 = radius * radius;
    for (let dy = -radius; dy <= radius; dy++) {
        const half = Math.floor(Math.sqrt(Math.max(0, r2 - dy * dy)));
        const wy = oy + dy;
        const row = (wy & 3) * 4;
        let runStart = -half;
        let inRun = false;
        for (let dx = -half; dx <= half + 1; dx++) {
            const wx = ox + dx;
            const lit = dx <= half && PHAROS_BAYER4[row + (wx & 3)] < share;
            if (lit === inRun) continue;
            if (inRun) ctx.fillRect(cx + runStart, cy + dy, dx - runStart, 1);
            runStart = dx;
            inRun = lit;
        }
    }
}
