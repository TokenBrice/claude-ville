// 1.4 — world-locked cloud shadows. One tileable 256x256 value-noise field
// (two octaves plus a detail octave), baked once, sampled in world space by
// every record (ATMOSPHERE_COURSES_GLSL) and the open sea, and cut into three
// dithered courses there. Pure: no DOM.
export const CLOUD_TILE_SIZE = 256;
// World pixels per tile texel: one tile spans 1024 world px.
export const CLOUD_TILE_WORLD_SCALE = 4;
// 3.4 — a 1024 px tile repeats ~4.8x across a 5120 z1 frame, so the field is
// the tile read twice: `max(n1, weight x n2)`, n2 at `scale` x the size and
// shifted by `offset` world px. 1.75 x 1024 = 1792, so the combined field
// repeats every lcm(1024, 1792) = 7168 world px (CLOUD_FIELD_PERIOD); the
// drift wraps on that period.
export const CLOUD_SECOND_OCTAVE = Object.freeze({ scale: 1.75, offset: Object.freeze([317, 911]), weight: 0.9 });
export const CLOUD_FIELD_PERIOD = 7168;
// W6.3 — the lone cumulus: the shaders mix the field 0.3 : 0.7 with a dome
// (1 - r / radius) round the cloud's field point and cut two courses at
// these values, so the patch reaches about 0.35–0.6 of its radius.

export const LONE_CLOUD_THRESHOLDS = Object.freeze([0.55, 0.68]);
// SEA-1 (look `sea1` > 0) — the cloud field lies on the ground plane: a world
// point (x, y) reads the field at (x * 0.64, y * 1.0) (relaxed 2026-11-23,
// operator decision: village-scaled 1600 × 1024 world-px tile with whole 2-px
// Canvas texels and exact 32-bit integer parity). On land one firm course
// replaces the three nested rings: the rim (the covered share) one course,
// its core (CLOUD_PLANE_CORE of the share) two; open water takes no multiply
// (its shade is one stop of the lift).
export const CLOUD_PLANE = Object.freeze([0.64, 1.0]);
export const CLOUD_PLANE_CORE = 0.85;
// PERF-01 — exact 32-bit integer bilinear constants derived from CLOUD_TILE_*,
// CLOUD_FIELD_PERIOD, CLOUD_PLANE and CLOUD_SECOND_OCTAVE so GLSL, WGSL and the
// JS twin evaluate the same cloud field without hardware linear-filter drift.
const CLOUD_FIELD_SPAN_PX = CLOUD_TILE_WORLD_SCALE * CLOUD_TILE_SIZE;
const CLOUD_U16_PER_PX = Math.round(65536 / CLOUD_FIELD_SPAN_PX);
const CLOUD_OCT2_NUM = 4;
const CLOUD_OCT2_DEN = Math.round(CLOUD_SECOND_OCTAVE.scale * CLOUD_OCT2_NUM);
const intGcd = (a, b) => (b === 0 ? a : intGcd(b, a % b));
const intLcm = (a, b) => (a / intGcd(a, b)) * b;
const CLOUD_PLANE_PERIOD = CLOUD_PLANE.map(s => Math.round(CLOUD_FIELD_PERIOD / s));
const CLOUD_SHIFT_LCM = intLcm(CLOUD_FIELD_PERIOD, intLcm(CLOUD_PLANE_PERIOD[0], CLOUD_PLANE_PERIOD[1]));
const CLOUD_OCT2_WEIGHT_MILLI = Math.round(CLOUD_SECOND_OCTAVE.weight * 1000);
const CLOUD_OCT2_WEIGHT_GCD = intGcd(CLOUD_OCT2_WEIGHT_MILLI, 1000);
export const CLOUD_INT_CONSTANTS = Object.freeze({
    spanPx: CLOUD_FIELD_SPAN_PX,
    u16PerPx: CLOUD_U16_PER_PX,
    u16Half: Math.round(CLOUD_U16_PER_PX / 2),
    periodPx: CLOUD_FIELD_PERIOD,
    periodU16: Math.round(CLOUD_FIELD_PERIOD * CLOUD_U16_PER_PX),
    shiftLcm: CLOUD_SHIFT_LCM,
    planePeriod: Object.freeze(CLOUD_PLANE_PERIOD),
    planeScale100: Object.freeze(CLOUD_PLANE.map(s => Math.round(s * CLOUD_U16_PER_PX * 100))),
    planeHalf100: Object.freeze(CLOUD_PLANE.map(s => Math.round(0.5 * s * CLOUD_U16_PER_PX * 100))),
    oct2Num: CLOUD_OCT2_NUM,
    oct2Den: CLOUD_OCT2_DEN,
    oct2Half: Math.floor(CLOUD_OCT2_DEN / 2),
    oct2OffsetU16: Object.freeze(CLOUD_SECOND_OCTAVE.offset.map(o => Math.round(o * CLOUD_U16_PER_PX))),
    oct2WeightMilli: CLOUD_OCT2_WEIGHT_MILLI,
    oct2WeightNum: CLOUD_OCT2_WEIGHT_MILLI / CLOUD_OCT2_WEIGHT_GCD,
    oct2WeightDen: 1000 / CLOUD_OCT2_WEIGHT_GCD,
});
// SEA-1 — sunlit water lifts by up to this many palette stops (by day, under
// a visible sun, outside the cloud shade), never lighter than stop
// SEA_SUN_LIFT_FLOOR (a stop already lighter keeps its own), so a lifted
// body (5 -> 3), its lit slope (3 -> 2) and trough (6 -> 4) stay three tones.
export const SEA_SUN_LIFT_STOPS = 2;
export const SEA_SUN_LIFT_FLOOR = 2;
// SEA-2 (look `sea2`) — the sky's share on lit open water (a set's lit slope
// and the static swell caps; never the body, troughs, shade or moving
// dashes), at the texel's own value (hue only), times the look and the day
// (1 − the water's night). Warm horizon inside the sun's road on the open
// sea, the cool water sky outside it.
export const SEA_SKY_WEIGHT = 0.3;
// SEA-3 (look `sea3`) — the sea state from the one wind's knot speed
// |windX| (Wind.baseWindX): calm below `calm` × strength, fresh from
// `fresh` + (1 − strength) × 0.4, storm on the weather's storm flag,
// breeze (today's sea) between; `hysteresis` keeps a state from flapping.
// Calm: no caps or deep dashes on open water, glassy lanes (the cloud tile
// at `lane` scale over `laneThreshold`) take the sky's hue at `laneWeight`.
// Fresh: `freshCaps` more cap clusters, and whitecap streak rows: one texel
// row in every `streakRow`, `streakCell`-px cells holding a streak of
// `streakLength[0]` + up to `streakLength[1]` − 1 px at `streakDensity` ×
// strength, its two downwind texels FOAM, the rest one
// stop lighter, sliding downwind one world px per two 6 Hz water ticks.
export const SEA_STATE = Object.freeze({
    calm: 0.25,
    fresh: 0.7,
    hysteresis: 0.04,
    lane: Object.freeze([1536, 64]),
    laneOffset: Object.freeze([0.61, 0.27]),
    laneThreshold: 0.56,
    laneWeight: 0.4,
    freshCaps: 0.2,
    streakRow: 6,
    streakCell: 32,
    streakLength: Object.freeze([6, 10]),
    streakDensity: 0.28,
    // Wrap of the streak shift: a multiple of streakCell (~9 h at 3 px/s).
    streakWrap: 98304,
});

/** SEA-1 — the field's scale per axis at a `sea1` strength (1, 1 when off). */
export function cloudPlaneScale(strength) {
    return strength > 0 ? CLOUD_PLANE : [1, 1];
}

// r2 — the two stops arrive on the real sun: the first as it clears the
// horizon, the second above about 10°, each swept in across SEA_LIFT_BAND
// degrees of elevation (the shaders take floor(lift + the sea's own Bayer
// order), so a stop arrives a sixteenth of the sea per JS step, world-
// anchored, never the whole sea in one frame).
const SEA_LIFT_ELEVATIONS = Object.freeze([0, 10]);
const SEA_LIFT_BAND = 2;
// r6 — the C2 sun band from which the lift is on (whole at the second).
const SEA_LIFT_SUN_GATE = Object.freeze([0.5, 0.7]);
// r6 — the frame lift moves at most this many stops per 6 Hz water tick
// toward its target (GpuFrameState.slewSeaLift): a sixteenth a second, so a
// weather change spreads a stop over 16 s (under a stop in any 10 s) and
// never steps the whole sea at once.
export const SEA_LIFT_SLEW = 1 / 96;

/**
 * SEA-1 — the sunlit water's lift in stops at a strength and sun band.
 * With `elevationDeg` (the real sun) it is fractional, in sixteenths: each
 * stop sweeps in over SEA_LIFT_BAND degrees above its SEA_LIFT_ELEVATIONS
 * entry. Without it (no solar snapshot), whole stops on the sun band.
 */
export function seaSunLiftStops(strength, sunBand, elevationDeg) {
    if (!(strength > 0)) return 0;
    const band = Math.max(0, Math.min(1, Number(sunBand) || 0));
    const elevation = Number(elevationDeg);
    if (!Number.isFinite(elevation)) return Math.floor(SEA_SUN_LIFT_STOPS * strength * band + 0.5);
    const unit = value => Math.max(0, Math.min(1, value));
    const stops = SEA_LIFT_ELEVATIONS.reduce((sum, at) => sum + unit((elevation - at) / SEA_LIFT_BAND), 0);
    // The sun band only gates, never dims: from SEA_LIFT_SUN_GATE, above the
    // steady overcast band (0.2), so overcast, rain and night have none.
    const sun = unit((band - SEA_LIFT_SUN_GATE[0]) / (SEA_LIFT_SUN_GATE[1] - SEA_LIFT_SUN_GATE[0]));
    // r6 — the strength is a ceiling on the stops (2 × strength), never a
    // multiplier: at 0.5 the first stop sweeps in whole and nothing follows.
    return Math.round(Math.min(stops * sun, SEA_SUN_LIFT_STOPS * Math.min(1, strength)) * 16) / 16;
}

/**
 * 1.4 / 3.4 — the share of the ground and sea under a cloud course at a
 * weather's cloud cover, one rule for both backends (GpuFrameState
 * `resolveAtmosphereCourses`, CloudShadowCourses). Floor lowered from 0.15 to
 * 0.04 (relaxed 2026-11-23, operator decision) so clear days cast sparse
 * shadows (~12 %) and partly cloudy reaches ~45 %.
 */
export function cloudCoveredShare(cover) {
    const value = Number(cover);
    return Math.max(0, Math.min(0.45, ((Number.isFinite(value) ? value : 0) - 0.04) * 2.0));
}

function sampleCloudTile(data, size, u, v) {
    // Bilinear with REPEAT, texel centres at (i + 0.5) / size: the GPU's
    // LINEAR sampler on the uploaded tile.
    const x = u * size - 0.5;
    const y = v * size - 0.5;
    const x0 = Math.floor(x);
    const y0 = Math.floor(y);
    const fx = x - x0;
    const fy = y - y0;
    const at = (ix, iy) => data[((((iy % size) + size) % size) * size + (((ix % size) + size) % size)) * 4] / 255;
    const top = at(x0, y0) + (at(x0 + 1, y0) - at(x0, y0)) * fx;
    const bottom = at(x0, y0 + 1) + (at(x0 + 1, y0 + 1) - at(x0, y0 + 1)) * fx;
    return top + (bottom - top) * fy;
}

/**
 * 3.4 — the combined cloud field at world point (x, y) (drift applied by the
 * caller), as the shader reads it from the RGBA tile `data`.
 */
export function cloudFieldAt(data, x, y, size = CLOUD_TILE_SIZE) {
    const span = CLOUD_TILE_WORLD_SCALE * size;
    const n1 = sampleCloudTile(data, size, x / span, y / span);
    const { scale, offset, weight } = CLOUD_SECOND_OCTAVE;
    const n2 = sampleCloudTile(data, size, (x / scale + offset[0]) / span, (y / scale + offset[1]) / span);
    return Math.max(n1, n2 * weight);
}

/**
 * PERF-01 — exact JS twin of the GLSL/WGSL positive 32-bit integer bilinear
 * cloud-tile sampler (returns 0..16711680 = 255 * 65536).
 */
function cloudTileBilinear16(data, u16x, u16y, size = CLOUD_TILE_SIZE) {
    const sx = (u16x - 128) & 65535;
    const sy = (u16y - 128) & 65535;
    const t0x = sx >> 8;
    const t0y = sy >> 8;
    const fx = sx & 255;
    const fy = sy & 255;
    const mask = size - 1;
    const byteAt = (ix, iy) => data[(((iy & mask) * size) + (ix & mask)) * 4];
    const a = byteAt(t0x, t0y);
    const b = byteAt(t0x + 1, t0y);
    const c = byteAt(t0x, t0y + 1);
    const d = byteAt(t0x + 1, t0y + 1);
    const top = a * 256 + (b - a) * fx;
    const bot = c * 256 + (d - c) * fx;
    return top * 256 + (bot - top) * fy;
}

/**
 * PERF-01 — exact JS twin of GLSL/WGSL `cloudNoiseIntAt(ic)` (0..16711680),
 * deriving all scales and weights from `CLOUD_INT_CONSTANTS`.
 */
export function cloudNoiseIntAt(data, icx, icy, driftX = 0, driftY = 0, planeOn = false, size = CLOUD_TILE_SIZE) {
    const C = CLOUD_INT_CONSTANTS;
    const ix = Math.floor(icx);
    const iy = Math.floor(icy);
    let baseX;
    let baseY;
    if (planeOn) {
        const wx = ((ix % C.planePeriod[0]) + C.planePeriod[0]) % C.planePeriod[0];
        const wy = ((iy % C.planePeriod[1]) + C.planePeriod[1]) % C.planePeriod[1];
        baseX = Math.trunc((wx * C.planeScale100[0] + C.planeHalf100[0] + 50) / 100);
        baseY = Math.trunc((wy * C.planeScale100[1] + C.planeHalf100[1] + 50) / 100);
    } else {
        const wx = ((ix % C.periodPx) + C.periodPx) % C.periodPx;
        const wy = ((iy % C.periodPx) + C.periodPx) % C.periodPx;
        baseX = wx * C.u16PerPx + C.u16Half;
        baseY = wy * C.u16PerPx + C.u16Half;
    }
    const dx = Math.floor(driftX * C.u16PerPx + 0.5);
    const dy = Math.floor(driftY * C.u16PerPx + 0.5);
    const ipx = (((baseX + dx) % C.periodU16) + C.periodU16) % C.periodU16;
    const ipy = (((baseY + dy) % C.periodU16) + C.periodU16) % C.periodU16;
    const n1 = cloudTileBilinear16(data, ipx & 65535, ipy & 65535, size);
    const u2x = (Math.trunc((ipx * C.oct2Num + C.oct2Half) / C.oct2Den) + C.oct2OffsetU16[0]) & 65535;
    const u2y = (Math.trunc((ipy * C.oct2Num + C.oct2Half) / C.oct2Den) + C.oct2OffsetU16[1]) & 65535;
    const b2 = cloudTileBilinear16(data, u2x, u2y, size);
    const n2 = Math.trunc((b2 * C.oct2WeightNum + Math.floor(C.oct2WeightDen / 2)) / C.oct2WeightDen);
    return Math.max(n1, n2);
}

/**
 * The combined field's values over one CLOUD_FIELD_PERIOD, sorted ascending:
 * a covered share maps to an exact noise threshold (`sorted[(1 - share) n]`).
 */
export function sortedCloudField(data, size = CLOUD_TILE_SIZE, samples = 384) {
    const out = new Float32Array(samples * samples);
    const step = CLOUD_FIELD_PERIOD / samples;
    for (let j = 0; j < samples; j++) {
        for (let i = 0; i < samples; i++) out[j * samples + i] = cloudFieldAt(data, (i + 0.5) * step, (j + 0.5) * step, size);
    }
    return out.sort();
}

// C1, C2, C3, C5, C6, C4: the largest cloud enters last.
export const CUMULUS_STAMPS = Object.freeze([
    [400, 200, [[0,0,180,80],[150,-20,140,64],[-140,10,120,56],[40,-50,110,48]]],
    [1500, 420, [[0,0,220,96],[190,20,150,70],[-170,-10,130,60]]],
    [2600, 180, [[0,0,140,64],[110,-30,100,48],[-90,20,90,40],[30,40,80,36],[-40,-40,70,32]]],
    [2100, 1000, [[0,0,120,56],[90,10,80,40],[-80,-10,70,32]]],
    [3000, 700, [[0,0,200,90],[170,30,120,56],[-150,20,140,62],[60,-60,100,44]]],
    [900, 900, [[0,0,260,110],[220,-30,170,76],[-230,10,160,70],[0,-70,140,60]]],
]);
export const cumulusCount = share => Math.max(0, Math.min(6, Math.round(6 * share / 0.38)));

function bakeCumulus(data, size) {
    // R remains the weather texture for ruffles, mist and squalls. G identifies
    // the nearest stamp, B carries squared lobe distance at 1/128 resolution.
    for (let i = 2; i < data.length; i += 4) data[i] = 255;
    for (const [index, [cx, cy, lobes]] of CUMULUS_STAMPS.entries()) {
        for (const [dx, dy, rx, ry] of lobes) {
            const x0 = (cx + dx) * size / 3200, y0 = (cy + dy) * size / 1280;
            const w = rx * size / 3200, h = ry * size / 1280;
            for (let y = Math.floor(y0 - 1.42*h); y <= y0 + 1.42*h; y++) {
                for (let x = Math.floor(x0 - 1.42*w); x <= x0 + 1.42*w; x++) {
                    const d = Math.round(128 * (((x + 0.5 - x0) / w) ** 2 + ((y + 0.5 - y0) / h) ** 2));
                    const i = 4 * ((((y % size) + size) % size) * size + ((x % size) + size) % size);
                    if (d >= data[i + 2]) continue;
                    data[i + 1] = index + 1;
                    data[i + 2] = d;
                }
            }
        }
    }
}

export function buildCloudShadowTile(size = CLOUD_TILE_SIZE, seed = 0x5eed) {
    const data = new Uint8Array(size * size * 4);
    const hash = (x, y, octave) => {
        let h = (x * 374761393 + y * 668265263 + octave * 2147483647 + seed) | 0;
        h = Math.imul(h ^ (h >>> 13), 1274126177);
        return ((h ^ (h >>> 16)) >>> 0) / 4294967295;
    };
    const fade = t => t * t * (3 - 2 * t);
    const octaves = [
        { cells: 4, weight: 0.58 },
        { cells: 8, weight: 0.28 },
        { cells: 16, weight: 0.14 },
    ];
    const field = new Float32Array(size * size);
    let min = Infinity;
    let max = -Infinity;
    for (let y = 0; y < size; y++) {
        for (let x = 0; x < size; x++) {
            let value = 0;
            for (let index = 0; index < octaves.length; index++) {
                const { cells, weight } = octaves[index];
                const fx = (x / size) * cells;
                const fy = (y / size) * cells;
                const x0 = Math.floor(fx);
                const y0 = Math.floor(fy);
                const tx = fade(fx - x0);
                const ty = fade(fy - y0);
                // Lattice indices wrap on the cell count, so the tile repeats.
                const a = hash(x0 % cells, y0 % cells, index);
                const b = hash((x0 + 1) % cells, y0 % cells, index);
                const c = hash(x0 % cells, (y0 + 1) % cells, index);
                const d = hash((x0 + 1) % cells, (y0 + 1) % cells, index);
                value += weight * ((a + (b - a) * tx) + ((c + (d - c) * tx) - (a + (b - a) * tx)) * ty);
            }
            field[y * size + x] = value;
            if (value < min) min = value;
            if (value > max) max = value;
        }
    }
    const span = Math.max(1e-6, max - min);
    for (let index = 0; index < field.length; index++) {
        const value = Math.round(((field[index] - min) / span) * 255);
        const offset = index * 4;
        data[offset] = value;
        data[offset + 1] = value;
        data[offset + 2] = value;
        data[offset + 3] = 255;
    }
    bakeCumulus(data, size);
    return data;
}

// 1.6 — clear-daylight blend weight (0 at night, dusk, overcast, storm or fog;
// 1 on clear sunlit days) so lighter clear-air haze never changes night, storm
// or foggy scenes.
export function clearDayHazeWeight(fog = 0, daylight = 0, cloudCover = 0) {
    const f = Math.max(0, Math.min(1, Number(fog) || 0));
    const d = Math.max(0, Math.min(1, Number(daylight) || 0));
    const c = Math.max(0, Math.min(1, Number(cloudCover) || 0));
    const dayShare = Math.max(0, Math.min(1, (d - 0.30) / 0.60));
    const airShare = Math.max(0, Math.min(1, (0.20 - f) / 0.15));
    const skyShare = Math.max(0, Math.min(1, (0.85 - c) / 0.30));
    return dayShare * airShare * skyShare;
}

// NE v0.67.1 C — clear-night blend weight (night > 0.5, fog < 0.05,
// cloudCover < 0.35): lets crisp clear nights shed the overcast/fog haze curve
// without changing day, blue hour, overcast, rain, storm or fog.
export function clearNightHazeWeight(fog = 0, night = 0, cloudCover = 0) {
    const f = Math.max(0, Math.min(1, Number(fog) || 0));
    const n = Math.max(0, Math.min(1, Number(night) || 0));
    const c = Math.max(0, Math.min(1, Number(cloudCover) || 0));
    if (!(n > 0.5 && f < 0.05 && c < 0.35)) return 0;
    const nightShare = Math.max(0, Math.min(1, (n - 0.5) / 0.35));
    const airShare = Math.max(0, Math.min(1, (0.05 - f) / 0.04));
    const skyShare = Math.max(0, Math.min(1, (0.35 - c) / 0.20));
    return nightShare * airShare * skyShare;
}

// 1.6 / NE v0.67.1 C — screen-Y aerial perspective strength by zoom (base
// survey 0.18, tier 1 0.14, tier 2 0.08, tier 3 0.04), raised by fog. Clear
// daylight and clear night blend toward crisp clear-air stops
// (0.08 / 0.06 / 0.03 / 0.01); storm, overcast and fog stay on the base curve.
export function aerialPerspectiveStrength(zoom = 1, fog = 0, clearDay = 0, clearNight = 0) {
    const z = Math.max(0.25, Number(zoom) || 1);
    const f = Math.max(0, Math.min(1, Number(fog) || 0));
    const air = Math.max(0, Math.min(1, (0.20 - f) / 0.15));
    const clear = Math.max(0, Math.min(1, Number(clearDay) || 0)) * air;
    const night = Math.min(1 - clear, Math.max(0, Math.min(1, Number(clearNight) || 0)) * air);
    const baseStops = [[0.5, 0.18], [1, 0.14], [2, 0.08], [3, 0.04]];
    const clearStops = [[0.5, 0.08], [1, 0.06], [2, 0.03], [3, 0.01]];
    const nightStops = [[0.5, 0.08], [1, 0.06], [2, 0.03], [3, 0.01]];
    const sample = (stops) => {
        let strength = stops[stops.length - 1][1];
        if (z <= stops[0][0]) return stops[0][1];
        for (let index = 1; index < stops.length; index++) {
            const [z1, s1] = stops[index];
            const [z0, s0] = stops[index - 1];
            if (z <= z1) return s0 + (s1 - s0) * ((z - z0) / (z1 - z0));
        }
        return strength;
    };
    const base = sample(baseStops);
    let strength = clear > 0 ? base + (sample(clearStops) - base) * clear : base;
    if (night > 0) strength += (sample(nightStops) - base) * night;
    return strength * (1 + f);
}

// 1.6 / NE v0.67.1 C — vertical reach of the screen-Y aerial haze: 0.55 by
// default (storm, overcast, fog), pulling up to 0.30 in clear daylight and
// 0.35 on clear nights.
export function aerialHazeStart(fog = 0, clearDay = 0, clearNight = 0) {
    const f = Math.max(0, Math.min(1, Number(fog) || 0));
    const air = Math.max(0, Math.min(1, (0.20 - f) / 0.15));
    const clear = Math.max(0, Math.min(1, Number(clearDay) || 0)) * air;
    const night = Math.max(0, Math.min(1, Number(clearNight) || 0)) * air;
    if (clear <= 0 && night <= 0) return 0.55;
    if (clear >= 1) return 0.30;
    if (clear <= 0 && night >= 1) return 0.35;
    return Math.max(0.30, 0.55 - 0.25 * clear - 0.20 * night);
}
