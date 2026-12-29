// Deterministic fauna routes, poses and sprite-sheet coordinates.
// Callers supply the motion or atmosphere clock and reusable output records.
import { clampBetween as clamp } from '../../domain/utils/ColorMath.js';
import { DEER_DAWN_ROUTE, HERON_SHALLOWS, SHORE_FAUNA } from '../../config/scenery.js';

const FAUNA_SHEET_ROWS = Object.freeze(['south', 'east', 'north', 'west']);
const FAUNA_SHEET_ROWS_8 = Object.freeze(['south', 'south-east', 'east', 'north-east', 'north', 'north-west', 'west', 'south-west']);
const FAUNA_IDLE_DIRS = Object.freeze(new Set(['south-east', 'east', 'west', 'south-west']));
// Walk cadence: frames per second scale with speed (a trot is quicker).
const LIVESTOCK_FPS_PER_TILE_S = 26;
const LIVESTOCK_FPS = Object.freeze([4, 10]);
// A hen double-pecks on a brisk cadence while it stands.
const HEN_PECK_EVERY_S = 2.2;
const HEN_PECK_S = 0.34;
// The stag: out to its grazing point over DEER_WALK of the event, back
// over the last DEER_WALK; it turns to face the meadow at mid-graze, and
// fades in and out in DEER_FADE_STEPS over DEER_FADE of the event.
const DEER_WALK = 0.2;
const DEER_FADE = 0.06;
const DEER_FADE_STEPS = 4;

/**
 * W8.4a — one fauna sheet cell: rows FAUNA_SHEET_ROWS (south, east, north,
 * west), columns 0 standing and 1–4 walking; a one-row sheet faces east and
 * mirrors for west (`mirror`). `entry` carries `frameW`/`frameH`; `img`
 * (else the entry's `width`/`height`) the sheet size. Null when unusable.
 */
export function faunaSheetFrame(entry, dir = 'south', frame = 0, img = null, out = {}) {
    const sw = Number(entry?.frameW) | 0;
    const sh = Number(entry?.frameH) | 0;
    if (sw <= 0 || sh <= 0) return null;
    const cols = Math.floor((Number(img?.width ?? entry.width) | 0) / sw);
    const rows = Math.floor((Number(img?.height ?? entry.height) | 0) / sh);
    if (cols <= 0 || rows <= 0) return null;
    const eightWay = rows >= FAUNA_SHEET_ROWS_8.length;
    const fourWay = !eightWay && rows >= FAUNA_SHEET_ROWS.length;
    out.sx = clamp(frame | 0, 0, cols - 1) * sw;
    if (eightWay) {
        out.sy = Math.max(0, FAUNA_SHEET_ROWS_8.indexOf(dir)) * sh;
        out.mirror = false;
    } else if (fourWay) {
        const mapped = dir === 'south-east' || dir === 'north-east' ? 'east'
            : dir === 'south-west' || dir === 'north-west' ? 'west' : dir;
        out.sy = Math.max(0, FAUNA_SHEET_ROWS.indexOf(mapped)) * sh;
        out.mirror = false;
    } else {
        out.sy = 0;
        out.mirror = dir === 'west' || dir === 'south-west' || dir === 'north-west';
    }
    out.sw = sw;
    out.sh = sh;
    return out;
}

// The screen facing from one tile point toward another (`sideOnly`: east
// or west, for single-row sheets; `eightWay`: full 8-direction compass).
export function faceToward(from, to, sideOnly = false, eightWay = false) {
    const sdx = (to.tileX - to.tileY) - (from.tileX - from.tileY);
    const sdy = ((to.tileX + to.tileY) - (from.tileX + from.tileY)) / 2;
    if (sideOnly) return sdx < 0 ? 'west' : 'east';
    if (eightWay) {
        const sector = (Math.round((Math.PI / 2 - Math.atan2(sdy, sdx)) / (Math.PI / 4)) % 8 + 8) % 8;
        return FAUNA_SHEET_ROWS_8[sector];
    }
    if (Math.abs(sdx) >= Math.abs(sdy)) return sdx < 0 ? 'west' : 'east';
    return sdy < 0 ? 'north' : 'south';
}

function livestockHoldS(route, index) {
    const [min, max] = route.holdS || [20, 40];
    return min + (max - min) * hashUnit((Number(route.phase) || 0) * 1000 + index * 37 + 11);
}

export function walkFps(tilesPerS) {
    return clamp(tilesPerS * LIVESTOCK_FPS_PER_TILE_S, LIVESTOCK_FPS[0], LIVESTOCK_FPS[1]);
}

/**
 * W8.4a — livestock `route`'s pose at its walk clock `clockMs`: it stands
 * at each point for a seeded `holdS` span (a hen pecks now and then), then
 * walks to the next at `speed` tiles/s, round the loop. `still` holds the
 * standing frame wherever the clock left it; held in the wet, the caller
 * passes the knot wind as `tailWind` and the animal turns tail to the rain,
 * facing downwind where its route's `tailFaces` allow (QW-3). Writes
 * `{ tileX, tileY, walking, dir, frame }` into `out`.
 */
export function livestockPose(route, clockMs, { still = false, tailWind = 0, sleep = 0, eightWay = false, authoredStates = false } = {}, out = {}) {
    const points = route?.points;
    const n = points?.length || 0;
    out.walking = false;
    out.frame = 0;
    if (!n) return out;
    const lee = still && Number(tailWind) ? (tailWind < 0 ? 'west' : 'east') : null;
    const downwind = lee && (!route.tailFaces || route.tailFaces.includes(lee)) ? lee : null;
    const hen = route.kind === 'hen';
    const speed = Math.max(0.01, Number(route.speed) || 0.2);
    let period = 0;
    for (let i = 0; i < n; i++) {
        period += livestockHoldS(route, i);
        if (n > 1) period += Math.hypot(points[(i + 1) % n].tileX - points[i].tileX, points[(i + 1) % n].tileY - points[i].tileY) / speed;
    }
    let t = fract((Number(clockMs) || 0) / 1000 / period + (Number(route.phase) || 0)) * period;
    for (let i = 0; i < n; i++) {
        const from = points[i];
        const to = points[(i + 1) % n];
        const hold = livestockHoldS(route, i);
        if (t < hold || n === 1) {
            out.tileX = from.tileX;
            out.tileY = from.tileY;
            const face = from.face && (!hen || from.face === 'east' || from.face === 'west') ? from.face : null;
            let dir = downwind || face || (n > 1 ? faceToward(points[(i - 1 + n) % n], from, hen, eightWay) : 'east');
            if (still && sleep && !hen && !downwind) {
                out.frame = sleep === 2 ? 9 : 8;
            } else if (!still) {
                // Mid-hold curious glance the opposite way on alternating stops.
                if ((dir === 'east' || dir === 'west') && hold >= 2.2 && (i & 1) === 1
                    && t >= hold * 0.56 && t < hold * 0.84) {
                    dir = dir === 'east' ? 'west' : 'east';
                }
                if (hen) {
                    const peckPhase = fract((t + 0.35 + i * 0.27) / HEN_PECK_EVERY_S) * HEN_PECK_EVERY_S;
                    if (peckPhase < HEN_PECK_S) {
                        out.frame = 1;
                    } else if (peckPhase >= HEN_PECK_S + 0.16 && peckPhase < HEN_PECK_S * 2 + 0.16) {
                        out.frame = authoredStates ? 5 : 1;
                    }
                } else if (authoredStates && FAUNA_IDLE_DIRS.has(dir)) {
                    const beat = fract((t + 0.4 + i * 0.5) / 3.2);
                    if (beat < 0.68) out.frame = 5 + (Math.floor((t + i * 0.7) * 1.4) % 3);
                }
            }
            out.dir = dir;
            return out;
        }
        t -= hold;
        const walk = Math.hypot(to.tileX - from.tileX, to.tileY - from.tileY) / speed;
        if (t < walk) {
            const s = t / walk;
            out.tileX = from.tileX + (to.tileX - from.tileX) * s;
            out.tileY = from.tileY + (to.tileY - from.tileY) * s;
            out.dir = downwind || faceToward(from, to, hen, eightWay);
            if (!still) {
                const step = Math.floor(t * walkFps(speed));
                out.walking = true;
                out.frame = hen ? (authoredStates ? 2 + (step % 3) : (step % 2 ? 2 : 0)) : 1 + (step % 4);
            } else if (sleep && !hen && !downwind) {
                out.frame = sleep === 2 ? 9 : 8;
            }
            return out;
        }
        t -= walk;
    }
    out.tileX = points[0].tileX;
    out.tileY = points[0].tileY;
    out.dir = downwind || points[0].face || 'south';
    return out;
}

/**
 * AW-P15 — the `deer-at-dawn` stag at `progress` (0–1) through an event
 * `spanS` seconds long: out of the treeline to DEER_DAWN_ROUTE.graze over
 * DEER_WALK, grazing (turning to face the meadow halfway), back over the
 * last DEER_WALK; `alpha` steps in and out in DEER_FADE_STEPS quarters.
 */
export function deerDawnPose(progress, spanS = 100, out = {}, { eightWay = false, authoredStates = false, clockMs = 0 } = {}) {
    const p = clamp(Number(progress) || 0, 0, 1);
    const { from, graze } = DEER_DAWN_ROUTE;
    const walkS = Math.max(1, DEER_WALK * (Number(spanS) || 100));
    const speed = Math.hypot(graze.tileX - from.tileX, graze.tileY - from.tileY) / walkS;
    let a = from;
    let b = graze;
    let s = -1;
    if (p < DEER_WALK) s = p / DEER_WALK;
    else if (p > 1 - DEER_WALK) {
        a = graze;
        b = from;
        s = (p - (1 - DEER_WALK)) / DEER_WALK;
    }
    if (s >= 0) {
        out.tileX = a.tileX + (b.tileX - a.tileX) * s;
        out.tileY = a.tileY + (b.tileY - a.tileY) * s;
        out.dir = faceToward(a, b, false, eightWay);
        out.walking = true;
        out.frame = 1 + (Math.floor(s * walkS * walkFps(speed)) % 4);
    } else {
        out.tileX = graze.tileX;
        out.tileY = graze.tileY;
        out.dir = p < 0.5 ? faceToward(from, graze, false, eightWay) : (eightWay ? 'south-east' : 'south');
        out.walking = false;
        out.frame = authoredStates && FAUNA_IDLE_DIRS.has(out.dir)
            ? 5 + (Math.floor((Number(clockMs) || 0) / 720) % 3)
            : 0;
    }
    const edge = Math.min(p, 1 - p) / DEER_FADE;
    out.alpha = edge >= 1 ? 1 : Math.max(1, Math.ceil(edge * DEER_FADE_STEPS)) / DEER_FADE_STEPS;
    return out;
}

function hashUnit(n) {
    const s = Math.sin(n * 12.9898) * 43758.5453;
    return s - Math.floor(s);
}

export function fract(value) {
    return ((value % 1) + 1) % 1;
}

export function smoothstep(value) {
    const t = clamp(value, 0, 1);
    return t * t * (3 - 2 * t);
}

// The point at share `s` of the way along `points` (a closed loop when
// `closed`), by length.
export function polylinePoint(points, s, closed, out) {
    const count = closed ? points.length : points.length - 1;
    let total = 0;
    for (let i = 0; i < count; i++) {
        const a = points[i];
        const b = points[(i + 1) % points.length];
        total += Math.hypot(b.tileX - a.tileX, b.tileY - a.tileY);
    }
    let left = clamp(s, 0, 1) * total;
    for (let i = 0; i < count; i++) {
        const a = points[i];
        const b = points[(i + 1) % points.length];
        const length = Math.hypot(b.tileX - a.tileX, b.tileY - a.tileY);
        if (left <= length || i === count - 1) {
            const t = length > 0 ? clamp(left / length, 0, 1) : 0;
            out.tileX = a.tileX + (b.tileX - a.tileX) * t;
            out.tileY = a.tileY + (b.tileY - a.tileY) * t;
            return out;
        }
        left -= length;
    }
    out.tileX = points[0].tileX;
    out.tileY = points[0].tileY;
    return out;
}

/**
 * W6.5 — a fish school's tile point at motion time `motionMs`: a ping-pong
 * drift along its authored `path` over `driftS` seconds plus a small swim.
 */
export function fishSchoolPoint(fish, motionMs, out = { tileX: 0, tileY: 0 }) {
    const seconds = (Number(motionMs) || 0) / 1000;
    const phase = Number(fish.phase) || 0;
    if (fish.path?.length > 1) {
        const cycle = fract(seconds / (fish.driftS || 120) + phase / (Math.PI * 2));
        polylinePoint(fish.path, cycle < 0.5 ? cycle * 2 : 2 - cycle * 2, false, out);
    } else {
        out.tileX = fish.tileX;
        out.tileY = fish.tileY;
    }
    const radius = fish.radius ?? 0;
    out.tileX += Math.sin(seconds * 1.4 + phase) * radius;
    out.tileY += Math.cos(seconds * 0.9 + phase) * radius * 0.5;
    return out;
}

// W6.4 — ducks paddle for cover (the root and lily margins of their own
// water) while a squall approaches and through the rain, then back out;
// a storm still sends them in. One per CALM_WATER_FAUNA entry; every home,
// cover point and the path between them stays on water tiles that are not
// bridge deck (the tiles `drawWaterfowl` draws a duck on), so no duck
// vanishes on the way in or out.
const DUCK_COVER = Object.freeze([
    Object.freeze({ tileX: 10.6, tileY: 25.35 }),
    Object.freeze({ tileX: 22.5, tileY: 24.5 }),
    Object.freeze({ tileX: 12.9, tileY: 8.75 }),
    Object.freeze({ tileX: 14.8, tileY: 8.95 }),
]);
// W6.5 (AW-P4) — fauna journeys. Ducks swim home and up their bank through
// DUCK_HOMING (a span of dusk's progress) and back out through DUCK_WAKING
// (of dawn's), read off the atmosphere clock so a pinned or skipped hour
// lands them where that hour has them; a dabble beat tips two ducks of one
// basin head-under in some DABBLE_WINDOW_MS windows.
const DUCK_HOMING = Object.freeze([0.3, 0.7]);
const DUCK_WAKING = Object.freeze([0.3, 0.8]);
const DABBLE_WINDOW_MS = 90000;
const DABBLE_MS = 2400;
const DABBLE_PAIRS = Object.freeze([[0, 1], [2, 3]]);

/**
 * W6.5 — the ducks' share of the way ashore at the atmosphere clock's
 * `phase` and `phaseProgress`: 0 by day, rising across DUCK_HOMING of dusk
 * (home, then up the bank), 1 all night, falling across DUCK_WAKING of dawn.
 */
export function duckAshoreShare(phase, phaseProgress = 0) {
    const p = clamp(Number(phaseProgress) || 0, 0, 1);
    if (phase === 'night') return 1;
    if (phase === 'dusk') return clamp((p - DUCK_HOMING[0]) / (DUCK_HOMING[1] - DUCK_HOMING[0]), 0, 1);
    if (phase === 'dawn') return 1 - clamp((p - DUCK_WAKING[0]) / (DUCK_WAKING[1] - DUCK_WAKING[0]), 0, 1);
    return 0;
}

/**
 * W6.5 — duck `index`'s tile point: on its paddle loop (one lap per `lapS`
 * seconds of motion time), drawn toward its W6.4 cover by `cover`, and by
 * `ashore` home and then up to its bank (each share eased).
 */
export function duckPoint(duck, index, { motionMs = 0, cover = 0, ashore = 0 } = {}, out = { tileX: 0, tileY: 0 }) {
    let px = duck.tileX;
    let py = duck.tileY;
    if (duck.paddle?.length > 1) {
        polylinePoint(duck.paddle, fract((Number(motionMs) || 0) / 1000 / (duck.lapS || 200) + (Number(duck.phase) || 0) / (Math.PI * 2)), true, out);
        px = out.tileX;
        py = out.tileY;
    }
    const shelter = DUCK_COVER[index] || duck;
    const c = smoothstep(cover);
    let x = duck.tileX + (px - duck.tileX) * (1 - c) + (shelter.tileX - duck.tileX) * c;
    let y = duck.tileY + (py - duck.tileY) * (1 - c) + (shelter.tileY - duck.tileY) * c;
    const a = smoothstep(ashore);
    if (a > 0 && duck.bank) {
        if (a < 0.5) {
            x += (duck.tileX - x) * a * 2;
            y += (duck.tileY - y) * a * 2;
        } else {
            x = duck.tileX + (duck.bank.tileX - duck.tileX) * (a - 0.5) * 2;
            y = duck.tileY + (duck.bank.tileY - duck.tileY) * (a - 0.5) * 2;
        }
    }
    out.tileX = x;
    out.tileY = y;
    return out;
}

const DABBLE_OUT = { ducks: null, dip: [0, 0] };
/**
 * W6.5 — the dabble beat at motion time `motionMs`, or null: in about two
 * windows in five, 30 s in, one basin's pair tip head-under for 2.4 s
 * (staggered 300 ms; dip 1 texel easing in and out, 2 held). Shared record.
 */
export function dabbleAt(motionMs) {
    const t = Number(motionMs) || 0;
    const window = Math.floor(t / DABBLE_WINDOW_MS);
    const roll = hashUnit(window * 7.13 + 3.1);
    if (roll >= 0.4) return null;
    const local = t - window * DABBLE_WINDOW_MS - 30000;
    let any = false;
    for (let i = 0; i < 2; i++) {
        const at = local - i * 300;
        DABBLE_OUT.dip[i] = at >= 0 && at < DABBLE_MS ? (at < 200 || at >= DABBLE_MS - 200 ? 1 : 2) : 0;
        any ||= DABBLE_OUT.dip[i] > 0;
    }
    DABBLE_OUT.ducks = DABBLE_PAIRS[roll < 0.2 ? 0 : 1];
    return any ? DABBLE_OUT : null;
}

// QW-2 — the knot wind (Wind.baseWindX) from which a bird at rest turns its
// beak into the wind: a clear day's breeze and up, never fog's still air.
const UPWIND_FACING_WIND = 0.35;

/**
 * QW-2 — a roosting gull's or standing heron's facing (1 screen right, −1
 * left) under the knot wind `windX` (positive blows toward screen right):
 * upwind from |windX| UPWIND_FACING_WIND, so in a storm every roosting gull
 * faces the gale; the authored `facing` below it.
 */
export function upwindFacing(facing, windX) {
    const wind = Number(windX) || 0;
    if (Math.abs(wind) < UPWIND_FACING_WIND) return facing;
    return wind > 0 ? -1 : 1;
}

// A heron hop: take-off to landing, scaled by the hop's length, to a free
// shallow within HERON_HOP_REACH tiles (else the nearest), with two
// wingbeats over its first half, then a glide in. The stab-and-swallow beat
// is three 120 ms frames of the neck rows (above HERON_NECK_ROW) dipped
// forward, at the middle of its stay (C4 Minor, no residue).
const HERON_HOP_MS = Object.freeze([1800, 4200]);
const HERON_HOP_REACH = 5;
const HERON_STAB_FRAME_MS = 120;
export const HERON_STAB_DIP = Object.freeze([[0, 1], [-1, 2], [0, 1]]);

/**
 * W6.5 — a `heron-relocation` event's plan: which heron flies, from its
 * shallow to a free one within HERON_HOP_REACH tiles (else the nearest free
 * one; indices into HERON_SHALLOWS), and whether it stabs at the water while
 * it stays. Null for any other event.
 */
export function heronRelocation(event) {
    if (event?.kind !== 'heron-relocation' || !SHORE_FAUNA.length) return null;
    const seed = (Number(event.seed) || 0) * 1000;
    const heron = Math.min(SHORE_FAUNA.length - 1, Math.floor(hashUnit(seed + 1) * SHORE_FAUNA.length));
    const from = SHORE_FAUNA[heron].shallow;
    const origin = HERON_SHALLOWS[from];
    const homes = new Set(SHORE_FAUNA.map(item => item.shallow));
    const reach = index => Math.hypot(HERON_SHALLOWS[index].tileX - origin.tileX, HERON_SHALLOWS[index].tileY - origin.tileY);
    const free = HERON_SHALLOWS.map((_, index) => index).filter(index => !homes.has(index)).sort((p, q) => reach(p) - reach(q));
    if (!free.length) return null;
    const near = Math.max(1, free.filter(index => reach(index) <= HERON_HOP_REACH).length);
    const to = free[Math.min(near - 1, Math.floor(hashUnit(seed + 2) * near))];
    return { heron, from, to, stab: hashUnit(seed + 3) < 0.6 };
}

/**
 * W6.5 — heron `index`'s pose at atmosphere clock `clockMs` under the live
 * occasional `event`: on its shallow; or, for the event's heron, a hop out
 * (two wingbeats then a glide, an arc `altitude` world px high), the stay
 * (with the stab frame index 0–2 at its middle, else -1), and the hop home.
 * Standing, it faces west (its authored −1) in still air and upwind under the
 * knot wind `windX` from a breeze up (QW-2); in flight, its heading.
 */
export function heronPose(index, event, clockMs, out = {}, windX = 0) {
    const heron = SHORE_FAUNA[index];
    const home = HERON_SHALLOWS[heron?.shallow] || heron;
    out.tileX = home.tileX;
    out.tileY = home.tileY;
    out.altitude = 0;
    out.flying = false;
    out.frame = 0;
    out.facing = upwindFacing(-1, windX);
    out.stab = -1;
    const plan = heronRelocation(event);
    if (!plan || plan.heron !== index) return out;
    const span = event.endMs - event.startMs;
    const t = clockMs - event.startMs;
    if (!(span > 0) || !(t >= 0) || t >= span) return out;
    const from = HERON_SHALLOWS[plan.from];
    const to = HERON_SHALLOWS[plan.to];
    const dist = Math.hypot(to.tileX - from.tileX, to.tileY - from.tileY);
    const hop = Math.min(span / 3, clamp(1600 + 220 * dist, HERON_HOP_MS[0], HERON_HOP_MS[1]));
    let a = to;
    let b = to;
    let s = -1;
    if (t < hop) {
        a = from;
        s = t / hop;
    } else if (t >= span - hop) {
        b = from;
        s = (t - (span - hop)) / hop;
    }
    if (s < 0) {
        out.tileX = to.tileX;
        out.tileY = to.tileY;
        const mid = span / 2 - (HERON_STAB_FRAME_MS * HERON_STAB_DIP.length) / 2;
        if (plan.stab && t >= mid && t < mid + HERON_STAB_FRAME_MS * HERON_STAB_DIP.length) {
            out.stab = Math.floor((t - mid) / HERON_STAB_FRAME_MS);
        }
        return out;
    }
    const eased = smoothstep(s);
    out.tileX = a.tileX + (b.tileX - a.tileX) * eased;
    out.tileY = a.tileY + (b.tileY - a.tileY) * eased;
    out.altitude = Math.round(Math.sin(Math.PI * s) * (10 + 3 * dist));
    out.flying = out.altitude > 0;
    // Two wingbeats (0 up, 1 down, up, down) over the first half, then the
    // glide frame (2) in.
    out.frame = s < 0.5 ? Math.floor(s * 8) % 2 : 2;
    // Airborne it faces its heading; at a hop's ground ends it still stands.
    if (out.flying) out.facing = (b.tileX - b.tileY) - (a.tileX - a.tileY) > 0 ? 1 : -1;
    return out;
}
