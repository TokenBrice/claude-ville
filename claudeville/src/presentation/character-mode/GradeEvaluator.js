// C2 — one grade evaluator (the Opus 5.5 aesthetic plan).
//
// A single pure function turns the real clock, the real weather and the moon
// into the whole world grade. It is evaluated on the CPU (once per atmosphere
// snapshot, memoized by the caller) and consumed by the resident composite,
// the hybrid PostFx pass and the Canvas fallback, so every backend grades the
// island with the same numbers. No DOM, no time source, no agent state: the
// grade follows the clock and the sky only (the "red sky on error" kill stays
// respected).
//
// Output channels are 0..1 floats. The shader convention (GpuWorldPolicy's
// GRADE_GLSL, mirrored by the Canvas fallback) is, per unpremultiplied albedo:
//
//   Lin   = luma(albedo)                               key for the split tone
//   c     = mix(Lin * purkinje, albedo, saturation)  night desaturates toward
//                                                     a Purkinje-blue grey
//   c    *= gain * exposure                          time-of-day ambient
//   c     = lift + c * (1 - lift)                    never pitch black
//   c     = pow(c, gamma)                            mid contrast
//   c    *= mix(mix(1, shadowTint, sh(Lin)), highlightTint, hi(Lin))
//   c    /= max(1, max(c.r, c.g, c.b))               highlight protection
//
// Local light pools and authored emission are added after the grade, so lit
// pixels keep their real colour at night (the emissive exemption).

import { clamp, finite, rgbLuma as luma, sampleSkyLadder } from '../../domain/utils/ColorMath.js';
import { RECEIVER_LUMA_CEILING } from '../../config/artPalette.js';

const DAY_MINUTES = 24 * 60;

// Exposure never falls below this: the darkest storm night keeps readable
// ground ("Do not do: pitch-black nights").
export const GRADE_EXPOSURE_FLOOR = 0.40;
// The weather rows also spend value through `gain`, which the exposure floor
// cannot see. The effective ambient (exposure x luma(gain), what an unlit
// mid-grey becomes) never falls below this: a storm night stays readable under
// clear deep night (effective ambient ~0.46, or ~0.44 at MOONLIT_NIGHT_STRENGTH 0),
// never at black. NE P2.1 — lowered from 0.52 with the Opus P night keys (2026-11-24).
export const GRADE_AMBIENT_FLOOR = 0.42;

// Rec.709 luma weights, shared with the shaders.

function smoothstep(t) {
    const x = clamp(t);
    return x * x * (3 - 2 * x);
}

function hexToRgb01(hex) {
    const text = String(hex).replace('#', '');
    return [
        parseInt(text.slice(0, 2), 16) / 255,
        parseInt(text.slice(2, 4), 16) / 255,
        parseInt(text.slice(4, 6), 16) / 255,
    ];
}

function rgb01ToHex(rgb) {
    return `#${rgb.map(channel => Math.round(clamp(channel) * 255).toString(16).padStart(2, '0')).join('')}`;
}

// A tint whose luma is 1: it moves hue without moving value.
function lumaNormalized(rgb) {
    const l = Math.max(1e-4, luma(rgb));
    return [rgb[0] / l, rgb[1] / l, rgb[2] / l];
}

function lerp(a, b, t) {
    return a + (b - a) * t;
}

function lerp3(a, b, t) {
    return [lerp(a[0], b[0], t), lerp(a[1], b[1], t), lerp(a[2], b[2], t)];
}

function mul3(a, b) {
    return [a[0] * b[0], a[1] * b[1], a[2] * b[2]];
}

function towardOne3(a, t) {
    return lerp3(a, [1, 1, 1], t);
}

const NEUTRAL = Object.freeze([1, 1, 1]);
// The desaturation target is a moonlit blue-teal: with the cool `gain` it
// carries the night's colour, while the albedo keeps enough of its own hue
// that grass, roofs and water stay identifiable.
const PURKINJE_BLUE = Object.freeze(lumaNormalized([0.93, 1.0, 1.07]));

// The 8 authored daily keys. Minutes are the authored day; the dawn-side
// keys follow the day's sunrise shift and the dusk-side keys (golden hour,
// blue hour and night) its sunset shift, so the grade stays in step with the
// sky and the solar vector. LA-2: the shifts are the real sun's
// (AtmosphereState.solarStateForDate): `sunrise` sits on the real sunrise,
// `golden-hour` 20 min before the real sunset (its own `goldenShift`, so
// the light stays warm until the sun sets) and `blue-hour` on the real
// civil dusk. Night keeps its authored 135 min
// after blue hour, so a June evening never squeezes it under 90 min;
// noon and deep night stay put.
//
//   exposure/saturation  scalar ambient and colourfulness
//   gain                 per-channel ambient colour (the mid tint)
//   lift                 black floor colour
//   gamma                mid contrast exponent (>1 deepens mids)
//   shadowTint/highlightTint  luminance-keyed split tone, relative to gain
//   purkinje             0..1 weight of the blue-grey desaturation target
//   sunBand              how much of the authored two-course sun band applies
//   daylight             direct-sun share (cloud shadows ride it)
//   night                0..1 night weight (moon term, weather night course)
//   rake                 0..1 raking-sun cast length (RakingLight 1.5)
//   vignetteEdge/Alpha   the stepped edge darkening
//   sky/void/haze        colours for the sky, void and aerial-perspective
//                        consumers
//   approach             optional ease exponent on the segment INTO this key
//                        (t = smoothstep(local) ^ approach): > 1 holds the
//                        previous key longer and arrives late
//
// 1.1 (The Waking Isle) — the authored colour script, contract V6: each key
// has its own identity (rose mist at dawn, clean daylight, an amber key over
// violet shadows at golden hour, a cobalt blue hour, a moonlit night in which
// the lamps give colour back), measured on the fixed `readme-showcase` camera
// and asserted over the C1 ramps by scripts/tests/grade-colour-script.test.mjs.
// The 8 key names are a contract: the audio arrangement couples to them.
//
// L1-3 / NE P2.1 — the moonlit night: a moon term you can see (a full moon over
// a new moon is a +0.05 exposure course) and night shadows lifted from flat
// black to deep indigo, so silhouettes part from the ground.
// `MOONLIT_NIGHT_STRENGTH` scales the blue-hour, night and deep-night exposure,
// saturation and lift, and the moon saturation term, together.
const MOONLIT_NIGHT_STRENGTH = 1;

function moonlit(base, full) {
    return base + (full - base) * MOONLIT_NIGHT_STRENGTH;
}

function moonlit3(base, full) {
    return base.map((value, index) => moonlit(value, full[index]));
}

export const GRADE_KEYFRAMES = Object.freeze([
    Object.freeze({
        name: 'deep-night', minute: 2 * 60, side: 'night',
        // NE v0.67.1 D (exposure 0.49/0.51) & B (de-greened moonlight highlightTint).
        exposure: moonlit(0.49, 0.51), saturation: moonlit(0.52, 0.57),
        gain: [0.80, 0.92, 1.08], lift: moonlit3([0.010, 0.012, 0.023], [0.014, 0.018, 0.034]), gamma: 1.10,
        shadowTint: [0.78, 0.90, 1.15], highlightTint: [0.92, 0.97, 1.04],
        purkinje: 0.7, sunBand: 0, daylight: 0, night: 1, rake: 0,
        vignetteEdge: [0.72, 0.74, 0.82], vignetteAlpha: 0.38,
        skyTop: '#060a14', skyHorizon: '#11192a', voidColor: '#090f15', horizonHaze: '#162032',
    }),
    // L1-2 / NE P2.1 — pre-dawn is the tail of the night, not its darkest key:
    // keeps the arc monotone (>= 0.85x deep night) with a rosier gain, never
    // the 04:00 blackout.
    Object.freeze({
        name: 'pre-dawn', minute: 4 * 60 + 30, side: 'dawn',
        exposure: 0.56, saturation: 0.56,
        gain: [0.82, 0.91, 1.12], lift: [0.028, 0.040, 0.067], gamma: 1.02,
        shadowTint: [0.78, 0.91, 1.13], highlightTint: [1.10, 0.96, 1.04],
        purkinje: 0.8, sunBand: 0, daylight: 0, night: 0.85, rake: 0.25,
        vignetteEdge: [0.72, 0.72, 0.83], vignetteAlpha: 0.42,
        skyTop: '#13234b', skyHorizon: '#865979', voidColor: '#0c121b', horizonHaze: '#495779',
    }),
    // First light catches the pale stone. The mist below the pink horizon
    // reflects the cool sky into the steps and the shaded side of the court.
    Object.freeze({
        name: 'sunrise', minute: 6 * 60, side: 'dawn',
        exposure: 0.84, saturation: 0.84,
        gain: [1.01, 0.94, 1.02], lift: [0.040, 0.058, 0.095], gamma: 0.98,
        shadowTint: [0.75, 0.96, 1.21], highlightTint: [1.37, 0.95, 1.01],
        purkinje: 0.1, sunBand: 0.8, daylight: 0.55, night: 0.1, rake: 0.875,
        vignetteEdge: [0.80, 0.74, 0.80], vignetteAlpha: 0.34,
        skyTop: '#355d97', skyHorizon: '#f9aea1', voidColor: '#152131', horizonHaze: '#b6c3d0',
    }),
    Object.freeze({
        name: 'morning', minute: 8 * 60 + 30, side: 'dawn',
        exposure: 1.05, saturation: 1.00,
        gain: [1.00, 1.00, 1.02], lift: [0.004, 0.009, 0.018], gamma: 1.0,
        shadowTint: [0.82, 0.94, 1.13], highlightTint: [1.13, 1.03, 0.96],
        purkinje: 0, sunBand: 1, daylight: 1, night: 0, rake: 0.19,
        vignetteEdge: [0.86, 0.89, 0.93], vignetteAlpha: 0.12,
        skyTop: '#4f86b8', skyHorizon: '#b9d3e2', voidColor: '#16222b', horizonHaze: '#9cb6c6',
    }),
    Object.freeze({
        name: 'noon', minute: 12 * 60 + 30, side: 'noon',
        exposure: 1.08, saturation: 1.03,
        gain: [1.01, 1.02, 0.99], lift: [0, 0, 0], gamma: 1.0,
        shadowTint: [0.72, 0.87, 1.06], highlightTint: [1.10, 1.06, 0.94],
        purkinje: 0, sunBand: 1, daylight: 1, night: 0, rake: 0,
        vignetteEdge: [0.86, 0.89, 0.92], vignetteAlpha: 0.16,
        skyTop: '#357fbb', skyHorizon: '#acdcd9', voidColor: '#12232c', horizonHaze: '#8bbcc9',
    }),
    // Honey on the west faces, violet in the long shadows. Keep the key
    // redder than the yellow status plates and leave the green channel
    // open enough for the grass to hold its value through the afternoon.
    Object.freeze({
        name: 'golden-hour', minute: 18 * 60, side: 'golden', approach: 2.4,
        exposure: 0.95, saturation: 1.15,
        gain: [1.07, 0.98, 0.87], lift: [0.012, 0.004, 0.055], gamma: 1.08,
        shadowTint: [0.64, 0.62, 1.38], highlightTint: [1.38, 1.17, 0.72],
        purkinje: 0, sunBand: 1, daylight: 0.9, night: 0, rake: 1,
        vignetteEdge: [0.78, 0.70, 0.78], vignetteAlpha: 0.32,
        skyTop: '#495f99', skyHorizon: '#fbb76d', voidColor: '#211d32', horizonHaze: '#ba8896',
    }),
    // Blue hour is a cobalt dusk: bluer than golden hour, never darker than
    // night (the arc stays strictly monotone), keeping more of the albedo's
    // colour than the night key does; golden-hours gates dusk > night.
    Object.freeze({
        name: 'blue-hour', minute: 19 * 60 + 45, side: 'dusk',
        exposure: moonlit(0.74, 0.77), saturation: moonlit(0.70, 0.82),
        gain: [0.66, 0.84, 1.28], lift: moonlit3([0.016, 0.020, 0.034], [0.018, 0.024, 0.057]), gamma: 1.01,
        shadowTint: [0.73, 0.84, 1.13], highlightTint: [1.00, 1.06, 1.08],
        purkinje: 0.3, sunBand: 0.2, daylight: 0.1, night: 0.5, rake: 0.375,
        vignetteEdge: [0.74, 0.74, 0.84], vignetteAlpha: 0.40,
        skyTop: '#102768', skyHorizon: '#796c9f', voidColor: '#0b1730', horizonHaze: '#354e91',
    }),
    // NE P2.1 — Night is moonlit indigo, not dimmed day: the operator chose the
    // darker Opus P night on 2026-11-24 (22:00 net exposure ~0.62 with the
    // +0.05 moon term, gamma 1.10 mid-curve, lift [0.014, 0.018, 0.034]),
    // replacing the lighter velvet ~70 island meanLuma target so warm lamp
    // pools and lit panes read clearly against a dark indigo ground while
    // grass, stone and water keep their hues.
    Object.freeze({
        name: 'night', minute: 22 * 60, side: 'dusk',
        exposure: moonlit(0.56, 0.58), saturation: moonlit(0.58, 0.62),
        gain: [0.80, 0.92, 1.08], lift: moonlit3([0.010, 0.012, 0.023], [0.014, 0.018, 0.034]), gamma: 1.10,
        // NE v0.67.1 B — silver-blue moonlight highlights without the green bias.
        shadowTint: [0.78, 0.90, 1.15], highlightTint: [0.92, 0.97, 1.04],
        purkinje: 0.6, sunBand: 0, daylight: 0, night: 1, rake: 0,
        vignetteEdge: [0.74, 0.76, 0.84], vignetteAlpha: 0.36,
        skyTop: '#080e1d', skyHorizon: '#162033', voidColor: '#091016', horizonHaze: '#1a2538',
    }),
]);

// OA-L1 — face-keyed split tone per key: faceMix blends the luma key toward
// the face key; k = [up (sun), SW wall, SE wall, roof]; shade = up in cast shade.
const GRADE_FACE_KEYS = Object.freeze({
    'deep-night':  Object.freeze({ faceMix: 0,    k: [0, 0, 0, 0],               shade: 0 }),
    'pre-dawn':    Object.freeze({ faceMix: 0,    k: [0, 0, 0, 0],               shade: 0 }),
    sunrise:       Object.freeze({ faceMix: 0.76, k: [0.47, 0.88, -0.75, 0.28],  shade: -0.80 }),
    morning:       Object.freeze({ faceMix: 0.44, k: [0.50, 0.70, -0.60, 0.22],  shade: -0.70 }),
    noon:          Object.freeze({ faceMix: 0.66, k: [0.60, 0.78, -0.84, 0.14],  shade: -0.95 }),
    'golden-hour': Object.freeze({ faceMix: 0.85, k: [0.56, 0.91, -0.84, 0.28],  shade: -0.87 }),
    'blue-hour':   Object.freeze({ faceMix: 0,    k: [0, 0, 0, 0],               shade: 0 }),
    night:         Object.freeze({ faceMix: 0,    k: [0, 0, 0, 0],               shade: 0 }),
});

export const AFTERGLOW = Object.freeze({
    startAfterGolden: 20,   // min: the golden key sits 20 min before the real sunset (LA-2)
    span: 20, rampIn: 5, rampOut: 7, blueGuard: 6, quant: 16,
    saturation: 0.92,
    gainHue: [0.94, 0.90, 1.12],          // luma-normalized, applied at gain's own luma
    shadowTint: [0.86, 0.80, 1.26],
    highlightTint: [1.06, 0.94, 1.04],
    faceMix: 0.60, k: [-0.15, 0.10, -0.60, -0.10], shade: -0.60,
    skyTop: '#373763', skyHorizon: '#c08ea0', horizonHaze: '#896d86',
    alpenglowTint: [1.30, 1.00, 0.86], alpenglowGain: 1.10, alpenglowShare: 0.90,
});

export function afterglowWeight(minuteOfDay, shift) {
    const G = gradeKeyMinute('golden-hour', shift);
    const B = gradeKeyMinute('blue-hour', shift);
    const S = G + AFTERGLOW.startAfterGolden;                    // real sunset
    const end = Math.min(S + AFTERGLOW.span, B - AFTERGLOW.blueGuard);
    if (end - S < 6) return 0;
    const m = minuteOfDay < G - 60 ? minuteOfDay + DAY_MINUTES : minuteOfDay;
    const w = smoothstep((m - S) / AFTERGLOW.rampIn) * (1 - smoothstep((m - (end - AFTERGLOW.rampOut)) / AFTERGLOW.rampOut));
    return Math.round(w * AFTERGLOW.quant) / AFTERGLOW.quant;
}

export const SEA_FRESNEL_Y = Object.freeze([96, 352, 640]);              // world y course boundaries
export const SEA_FRESNEL_WEIGHT = Object.freeze([0.62, 0.46, 0.30, 0.0]); // course 0 (far) .. 3 (near)
export const SEA_FRESNEL_FAR = Object.freeze([1.0, 0.75, 0.40, 0.0]);     // share of seaFar in the sky colour
export const SEA_FRESNEL_BANDS = Object.freeze([4, 5, 6]);                // seamTable bands bending each boundary
export const SEA_FRESNEL_SEAM = 12;                                       // rows each side of a bent boundary its Bayer crossing takes
export const SEA_FRESNEL_REACH = 14 + SEA_FRESNEL_SEAM;                   // most rows a crossing sits from its boundary (bend + seam)

// The far sea mirrors the sky half way up from the horizon: rose and violet at
// golden hour, clean blue at noon. The horizon itself is amber, and amber at
// the water's dark value is brown. The painted ladder changes hue route in one
// step, so it eases in with the horizon's warmth; a cool horizon mixes straight.
// Nightfall eases it back to the horizon, violet at blue hour, indigo at night.
function seaSkyRgb(top, horizon, night) {
    const warm = clamp((horizon[0] - horizon[2] - 0.06) / 0.3);
    return sampleSkyLadder([top, horizon], 0.5).map((rose, i) => {
        const straight = (top[i] + horizon[i]) / 2;
        const sky = straight + (rose - straight) * warm;
        return sky + (horizon[i] - sky) * clamp(night);
    });
}

// gate: 1 by day, fades out between night 0.5 and 0.85 (night key night = 1 -> 0)
export const seaFresnelGate = (night) => Math.max(0, Math.min(1, (0.85 - night) / 0.35));

// Weather rows, applied after the time key. Tints are the plan's cool
// multiplies (rain #b2c4d6, storm #8e9fb4). Once the sky dims the multiply
// keeps its hue but spends less value (the night key already owns the
// darkness); storm keeps a little extra night darkness (`nightCourse`).
const GRADE_WEATHER_ROWS = Object.freeze({
    rain:     Object.freeze({ saturation: 0.74, tint: '#b2c4d6', nightCourse: 1,    flatten: 0.70, keyFlatten: 0.85, fillFlatten: 0.35, gammaTarget: 1.04, rakeKill: 0.90 }),
    storm:    Object.freeze({ saturation: 0.62, tint: '#8e9fb4', nightCourse: 0.94, flatten: 0.85, keyFlatten: 0.95, fillFlatten: 0.45, gammaTarget: 1.06, rakeKill: 1.00 }),
    overcast: Object.freeze({ saturation: 0.90, tint: '#c4ccd4', nightCourse: 1,    flatten: 0.55, keyFlatten: 0.80, fillFlatten: 0.30, gammaTarget: 1.04, rakeKill: 0.90 }),
    snow:     Object.freeze({ saturation: 0.84, tint: '#d6dde6', nightCourse: 1,    flatten: 0.45, keyFlatten: 0.70, fillFlatten: 0.30, gammaTarget: 1.00, rakeKill: 0.80 }),
    fog:      Object.freeze({ saturation: 0.80, tint: '#dfe3e6', nightCourse: 1,    flatten: 0.45, keyFlatten: 0.70, fillFlatten: 0.55, gammaTarget: 0.96, rakeKill: 0.80 }),
});
const WEATHER_GREY = Object.freeze({
    rain: Object.freeze({ sky: '#5b6674', haze: '#6e7a88', void: '#121a21' }),
    storm: Object.freeze({ sky: '#3a4150', haze: '#4a5262', void: '#0e1419' }),
    overcast: Object.freeze({ sky: '#7a8590', haze: '#8a949e', void: '#141d24' }),
    snow: Object.freeze({ sky: '#9aa4b0', haze: '#b0b8c2', void: '#161f27' }),
    fog: Object.freeze({ sky: '#9aa4ac', haze: '#aab2b8', void: '#18222a' }),
});

// The golden key has its own shift (warm until the real sunset); without
// one it keeps the authored 105 min before blue hour.
function keyMinutes(key, sunriseShift, sunsetShift, goldenShift = sunsetShift) {
    if (key.side === 'dawn') return key.minute + sunriseShift;
    if (key.side === 'golden') return key.minute + goldenShift;
    if (key.side === 'dusk') return key.minute + sunsetShift;
    return key.minute;
}

/** The minute of the day (may pass 1440) at which key `name` falls for a day shift. */
export function gradeKeyMinute(name, { sunriseShift = 0, sunsetShift = 0, goldenShift = sunsetShift } = {}) {
    const key = GRADE_KEYFRAMES.find(row => row.name === name);
    if (!key) throw new RangeError(`unknown grade key: ${name}`);
    return keyMinutes(key, sunriseShift, sunsetShift, goldenShift);
}

/**
 * The two keys around `minute` and the eased weight between them. Keys are
 * cyclic: deep night (02:00) follows night (22:00) across midnight.
 */
export function gradeKeysAt(minuteOfDay, { sunriseShift = 0, sunsetShift = 0, goldenShift = sunsetShift } = {}) {
    const minute = ((finite(minuteOfDay) % DAY_MINUTES) + DAY_MINUTES) % DAY_MINUTES;
    const keys = GRADE_KEYFRAMES;
    const count = keys.length;
    for (let index = 0; index < count; index++) {
        const from = keys[index];
        const to = keys[(index + 1) % count];
        const start = keyMinutes(from, sunriseShift, sunsetShift, goldenShift);
        let end = keyMinutes(to, sunriseShift, sunsetShift, goldenShift);
        if (end <= start) end += DAY_MINUTES;
        let local = minute;
        if (local < start) local += DAY_MINUTES;
        if (local >= start && local < end) {
            const eased = smoothstep((local - start) / (end - start));
            return { from, to, t: eased ** (to.approach ?? 1) };
        }
    }
    return { from: keys[0], to: keys[0], t: 0 };
}

function weatherWeights(weather, snowfall = 0) {
    const type = String(weather?.type || 'clear');
    const intensity = clamp(finite(weather?.intensity, 0.6));
    const cloudCover = clamp(finite(weather?.cloudCover, 0));
    const weight = clamp(0.4 + intensity * 0.75);
    // EY-4 — the snow row takes the rain weight and forecast snowstorm weight.
    // Modeled storms keep the authored storm grade.
    const rain = type === 'rain' ? weight : 0;
    const storm = type === 'storm' ? weight : 0;
    const snowMix = clamp(finite(snowfall, 0));
    const snowRain = rain * snowMix;
    const snowStorm = weather?.frozen === true ? storm * snowMix : 0;
    return {
        type,
        cloudCover,
        rain: rain - snowRain,
        snow: snowRain + snowStorm,
        storm: storm - snowStorm,
        // Overcast flattening follows real cover (> 0.7), whatever the label.
        overcast: type === 'overcast' ? weight : 0,
        fog: type === 'fog' ? weight : clamp(finite(weather?.fog, 0)) * 0.5,
        flat: clamp((cloudCover - 0.7) / 0.2),
    };
}

/**
 * C2. `minuteOfDay` 0..1440 (fractional allowed), `weather` an atmosphere
 * weather object ({ type, intensity, cloudCover, fog }), `moonPhase` the
 * lunar illumination 0..1 (or `{ illumination }`); `moonFill` (visibility x
 * illumination x cloud transmission, 0 outside night) wins when given.
 * Optional `sunriseShift`/`sunsetShift` (minutes) follow the real sun's day.
 * `snowfall` (0..1, EY-4) blends rain toward the snow row while settling
 * snow falls (GroundState `snowfallOn` times the `ey4` look strength).
 * `skyTransmission` is the fraction of stellar light reaching the ground.
 * Without an atmosphere the base color script has no sky contribution.
 */
export function evaluateGrade({
    minuteOfDay = 12 * 60,
    weather = null,
    moonPhase = 0,
    moonFill = null,
    sunriseShift = 0,
    sunsetShift = 0,
    goldenShift = sunsetShift,
    snowfall = 0,
    skyTransmission = 0,
} = {}) {
    const shift = { sunriseShift, sunsetShift, goldenShift };
    const minute = ((finite(minuteOfDay) % DAY_MINUTES) + DAY_MINUTES) % DAY_MINUTES;
    const { from, to, t } = gradeKeysAt(minute, shift);
    let exposure = lerp(from.exposure, to.exposure, t);
    let saturation = lerp(from.saturation, to.saturation, t);
    let gain = lerp3(from.gain, to.gain, t);
    let lift = lerp3(from.lift, to.lift, t);
    let gamma = lerp(from.gamma, to.gamma, t);
    let shadowTint = lerp3(from.shadowTint, to.shadowTint, t);
    let highlightTint = lerp3(from.highlightTint, to.highlightTint, t);
    let purkinjeWeight = lerp(from.purkinje, to.purkinje, t);
    let sunBand = lerp(from.sunBand, to.sunBand, t);
    let daylight = lerp(from.daylight, to.daylight, t);
    let rake = lerp(from.rake, to.rake, t);
    const night = lerp(from.night, to.night, t);
    let vignetteEdge = lerp3(from.vignetteEdge, to.vignetteEdge, t);
    let vignetteAlpha = lerp(from.vignetteAlpha, to.vignetteAlpha, t);
    let skyTop = lerp3(hexToRgb01(from.skyTop), hexToRgb01(to.skyTop), t);
    let skyHorizon = lerp3(hexToRgb01(from.skyHorizon), hexToRgb01(to.skyHorizon), t);
    let voidColor = lerp3(hexToRgb01(from.voidColor), hexToRgb01(to.voidColor), t);
    let horizonHaze = lerp3(hexToRgb01(from.horizonHaze), hexToRgb01(to.horizonHaze), t);

    const a = GRADE_FACE_KEYS[from.name];
    const b = GRADE_FACE_KEYS[to.name];
    let faceMix = lerp(a.faceMix, b.faceMix, t);
    let faceShade = lerp(a.shade, b.shade, t);
    const faceKey = a.k.map((k, i) => lerp(k, b.k[i], t));
    const afterglow = afterglowWeight(minute, shift);
    if (afterglow > 0) {
        const w = afterglow;
        const gainY = luma(gain);
        gain = lerp3(gain, lumaNormalized(AFTERGLOW.gainHue).map(c => c * gainY), w);
        saturation = lerp(saturation, AFTERGLOW.saturation, w);
        shadowTint = lerp3(shadowTint, AFTERGLOW.shadowTint, w);
        highlightTint = lerp3(highlightTint, AFTERGLOW.highlightTint, w);
        faceMix = lerp(faceMix, AFTERGLOW.faceMix, w);
        faceShade = lerp(faceShade, AFTERGLOW.shade, w);
        for (let i = 0; i < faceKey.length; i++) faceKey[i] = lerp(faceKey[i], AFTERGLOW.k[i], w);
        skyTop = lerp3(skyTop, hexToRgb01(AFTERGLOW.skyTop), w);
        skyHorizon = lerp3(skyHorizon, hexToRgb01(AFTERGLOW.skyHorizon), w);
        horizonHaze = lerp3(horizonHaze, hexToRgb01(AFTERGLOW.horizonHaze), w);
    }

    // Moon: a continuous night term (the three reviewed courses had the same
    // endpoints). A bright moon lifts the ambient and gives back a little
    // colour; a new moon leaves the authored night.
    const illumination = typeof moonPhase === 'object' && moonPhase
        ? clamp(finite(moonPhase.illumination, 0))
        : clamp(finite(moonPhase, 0));
    const moon = moonFill == null
        ? illumination * clamp(1 - clamp(finite(weather?.cloudCover, 0)) * 0.85)
        : clamp(finite(moonFill, 0));
    // NE P2.1 — +0.05 full-moon exposure step (replacing moonlit(0.05, 0.08)).
    exposure += 0.05 * moon * night;
    saturation += moonlit(0.03, 0.05) * moon * night;

    // A bright moon catches pale coping and slate glints. Keep the dark
    // sides indigo so the outline holds against the brighter horizon.
    // The quarter moon contributes ambient fill alone.
    const w = weatherWeights(weather, snowfall);
    // Skylight returns cool midtones and lifts the edges of the scene.
    // Leave the warm pools, fire and the lunar signal independent. The
    // diffuse contribution recedes as the moon supplies its own silver key.
    const air = clamp(skyTransmission) * smoothstep((night - 0.64) / 0.32)
        * (1 - smoothstep((clamp(weather?.cloudCover ?? 0) - 0.16) / 0.6)) * (1 - 0.38 * moon);
    if (air > 0) {
        exposure += 0.061 * air;
        saturation += 0.064 * air;
        gain = mul3(gain, lerp3(NEUTRAL, [1.01, 1.095, 1.19], air));
        lift = lift.map((v, k) => v + [0.002, 0.007, 0.016][k] * air);
        highlightTint = lerp3(highlightTint, [0.99, 1.18, 1.20], air);
        vignetteAlpha *= 1 - air * 0.36;
        skyHorizon = lerp3(skyHorizon, hexToRgb01('#355777'), 0.76 * air);
        horizonHaze = lerp3(horizonHaze, hexToRgb01('#223557'), air);
    }
    const silver = smoothstep((moon - 0.40) / 0.45) * smoothstep((night - 0.5) * 2) * (1 - w.flat);
    if (silver > 0) {
        highlightTint = lerp3(highlightTint, [1.06, 1.13, 1.23], silver);
        shadowTint = lerp3(shadowTint, [0.73, 0.81, 1.13], silver);
        skyTop = lerp3(skyTop, hexToRgb01('#102046'), silver);
        skyHorizon = lerp3(skyHorizon, hexToRgb01('#334b73'), silver);
        horizonHaze = lerp3(horizonHaze, hexToRgb01('#253b5d'), silver);
    }

    for (const kind of ['rain', 'snow', 'storm', 'overcast', 'fog']) {
        const weight = w[kind];
        if (weight <= 0) continue;
        const row = GRADE_WEATHER_ROWS[kind];
        // NE v0.67.1 R — ease weather desaturation to 45 % at night so rainy nights keep hue.
        const sat = kind === 'overcast' ? lerp(row.saturation, 0.82, night) : row.saturation;
        saturation *= lerp(1, sat, weight * lerp(1, 0.45, night));
        const tint = hexToRgb01(row.tint);
        // L1-1 — the weather charges its darkness once. By day the cool
        // multiply spends 70 % of its value (a storm noon was darker than a
        // clear midnight); once the sky dims (night, or a sky past golden
        // hour: the blue hour no longer pays the daytime price on top of the
        // falling ambient) it keeps the hue and spends a quarter.
        const dim = Math.max(night, 1 - smoothstep((daylight - 0.1) / 0.8));
        const value = lerp(1, luma(tint), lerp(0.7, 0.25, dim));
        const weatherTint = lumaNormalized(tint).map(channel => channel * value);
        gain = mul3(gain, lerp3(NEUTRAL, weatherTint, weight));
        exposure *= lerp(1, row.nightCourse, weight * night);
        // A covered sky flattens the split tone, clear-sun exposure boost and
        // sun band; at night half of the moonlit split tone survives, so
        // silhouettes keep their cool rim under cloud.
        const flatten = row.flatten * weight * lerp(1, 0.5, night);
        const hi = night === 1 ? flatten : lerp(row.keyFlatten * weight, flatten, night);
        const sh = night === 1 ? flatten : lerp(row.fillFlatten * weight, flatten, night);
        if (exposure > 1) exposure = lerp(exposure, 1, hi);
        shadowTint = towardOne3(shadowTint, sh);
        highlightTint = towardOne3(highlightTint, hi);
        const legacyGamma = lerp(gamma, 1, flatten * lerp(1, 0.5, night));
        const target = row.gammaTarget < 1 ? row.gammaTarget : Math.max(gamma, row.gammaTarget);
        gamma = night === 1 ? legacyGamma : lerp(lerp(gamma, target, weight), legacyGamma, night);
        rake *= 1 - lerp(row.rakeKill, row.flatten, night) * weight;
        vignetteAlpha = Math.min(0.52, vignetteAlpha + 0.06 * weight);
        const grey = WEATHER_GREY[kind];
        const skyWeight = weight * lerp(0.75, 0.35, night);
        skyTop = lerp3(skyTop, mul3(hexToRgb01(grey.sky), [exposure, exposure, exposure]), skyWeight);
        skyHorizon = lerp3(skyHorizon, mul3(hexToRgb01(grey.haze), [exposure, exposure, exposure]), skyWeight);
        horizonHaze = lerp3(horizonHaze, mul3(hexToRgb01(grey.haze), [exposure, exposure, exposure]), skyWeight);
        voidColor = lerp3(voidColor, hexToRgb01(grey.void), weight * 0.6);
    }
    // Overcast and fog: a covered or fogged sky leaves no sunny cloud shadows.
    const flat = Math.max(w.flat, w.rain + w.snow, w.storm);
    sunBand *= 1 - flat;
    faceMix *= 1 - flat;
    const cloudShadow = daylight * clamp((0.85 - w.cloudCover) / 0.15) * (1 - clamp(w.fog * 1.5));
    daylight *= 1 - flat * 0.7;
    if (w.flat > 0) {
        if (exposure > 1) exposure = lerp(exposure, 1, w.flat);
        shadowTint = towardOne3(shadowTint, w.flat * lerp(0.2, 0.5, night));
        highlightTint = towardOne3(highlightTint, w.flat * 0.5);
        rake *= 1 - w.flat * 0.5;
    }

    // A low ceiling leaves a strip of open sky at the waterline. A cool,
    // diffuse key still picks out limestone under the dark cloud bases.
    // Settling snow retains its pearl sky.
    const covered = w.overcast + w.rain + w.storm;
    const ceiling = covered * (1 - night);
    if (ceiling > 0) {
        const storm = w.storm + 0.5 * w.rain;
        skyTop = lerp3(skyTop, lerp3(hexToRgb01('#3b506b'), hexToRgb01('#212841'), storm), ceiling);
        skyHorizon = lerp3(skyHorizon, lerp3(hexToRgb01('#b7cdd0'), hexToRgb01('#8496ab'), storm), ceiling);
        horizonHaze = lerp3(horizonHaze, lerp3(hexToRgb01('#839caf'), hexToRgb01('#475776'), storm), ceiling);
        gain = mul3(gain, lerp3(NEUTRAL, [0.88, 0.94, 1.02], ceiling));
        // Cobalt and storm blue compound at twilight. Let diffuse skylight
        // carry the same value with enough red left for the status cloth.
        const twilight = smoothstep(2 * night) * smoothstep(3 * (1 - night));
        const diffuse = lumaNormalized([0.93, 1, 1.16]);
        const value = luma(gain);
        gain = lerp3(gain, diffuse.map(c => c * value), twilight * covered);
        // Keep the blue minus green split that drives the golden sea.
        shadowTint = shadowTint.map(channel => channel - 0.09 * ceiling);
        highlightTint = lerp3(highlightTint, [1.08, 1.12, 1.11], ceiling);
    }

    exposure = Math.max(GRADE_EXPOSURE_FLOOR, exposure);
    exposure = Math.max(exposure, GRADE_AMBIENT_FLOOR / Math.max(0.05, luma(gain)));
    saturation = clamp(saturation, 0, 1.2);
    purkinjeWeight = clamp(purkinjeWeight);
    const purkinje = lerp3(NEUTRAL, PURKINJE_BLUE, purkinjeWeight);

    const golden = gradeKeyMinute('golden-hour', shift);
    const glintEnd = Math.min(golden + 45, lampSettlingWindows(shift).duskStart);
    const windowGlint = Math.round(8 * smoothstep((minute - golden + 45) / 20)
        * smoothstep((glintEnd - minute) / 15)) / 8;
    const goldenMix = from.name === 'golden-hour' || to.name === 'golden-hour' ? faceMix : 0;
    const rimStrength = goldenMix * clamp((rake - 0.70) / 0.30) * clamp(daylight / 0.9) * (1 - afterglow);
    const seaFar = rgb01ToHex(seaSkyRgb(skyTop, skyHorizon, night));
    const fresnel = seaFresnelGate(night);
    const alpenglow = [...AFTERGLOW.alpenglowTint, AFTERGLOW.alpenglowGain];
    const grade = {
        faceMix, faceKey, faceShade, rimStrength, afterglow, alpenglow, windowGlint, seaFar, seaFresnelGate: fresnel,
        key: `${from.name}>${to.name}`,
        lift,
        gamma: [gamma, gamma, gamma],
        gain,
        saturation,
        purkinje,
        shadowTint,
        highlightTint,
        exposure,
        // The effective ambient multiplier (what an unlit mid-grey becomes),
        // for consumers that tint cached sprites instead of running the grade.
        ambientTint: mul3(gain, [exposure, exposure, exposure]).map(channel => clamp(channel)),
        // 1.2 — how hard local light pools multiply the surface: they carry
        // the frame once the ambient has fallen (blue hour, night) and stay a
        // faint accent while daylight or a bright overcast still lights it.
        // 1.1 — the blue-hour key is brighter than before, so the lamps would
        // lose the dusk to it; from the lamplight course on (19:30, the same
        // step the source energy takes) they carry the frame at the lamp
        // course's share. The settling course and the dawn keep the ambient
        // term, so sunrise stays rose mist.
        poolGain: 0.15 + 1.05 * Math.max(
            1 - smoothstep((exposure - 0.55) / 0.35),
            night,
            lampCarry(minuteOfDay, { sunriseShift, sunsetShift, goldenShift }),
        ),
        sunBand: clamp(sunBand),
        daylight: clamp(daylight),
        cloudShadow: clamp(cloudShadow),
        // 1.5 — how raking the sun is (golden hour, sunrise), authored per
        // key and flattened by cover; RakingLight gates it by `daylight`.
        rake: clamp(rake),
        night: clamp(night),
        vignetteEdge,
        vignetteAlpha: clamp(vignetteAlpha),
        fogColor: horizonHaze.map(channel => clamp(channel)),
        skyTop: rgb01ToHex(skyTop),
        skyHorizon: rgb01ToHex(skyHorizon),
        voidColor: rgb01ToHex(voidColor),
        horizonHaze: rgb01ToHex(horizonHaze),
    };
    grade.cacheKey = Object.values(grade).join('|');
    return grade;
}

/**
 * The same grade applied to one sRGB colour on the CPU (0..1 channels). The
 * GLSL in GpuWorldPolicy is the authority for pixels; this mirror lets the
 * Canvas fallback and cached-sprite consumers match it.
 */
export function applyGradeToRgb(rgb, grade) {
    return applyGradeToRgbFaced(rgb, grade, 9);
}

export function faceGuard(rgb, reference) {
    const [r, g, b] = rgb;
    const warm = r >= g && g >= b && g - b >= 0.25 * (r - b) && r > b;
    const c = capSaturation(rgb, warm && luma(rgb) > 0.50 ? 0.50 : 0.56);
    const cap = Math.min(luma(reference) * 1.12, RECEIVER_LUMA_CEILING);
    const y = luma(c);
    return y > cap ? c.map(channel => channel * cap / y) : c;
}

export function applyGradeToRgbFaced(rgb, grade, k) {
    const lin = luma(rgb);
    const out = [0, 0, 0];
    const faced = k <= 1.5 && grade.faceMix > 0 ? [] : null;
    const sh = 1 - smoothstep((lin - 0.06) / 0.36);
    const hi = smoothstep((lin - 0.38) / 0.44);
    for (let i = 0; i < 3; i++) {
        let c = lerp(lin * grade.purkinje[i], rgb[i], grade.saturation);
        c *= grade.gain[i] * grade.exposure;
        c = grade.lift[i] + Math.max(0, c) * (1 - grade.lift[i]);
        c = Math.pow(c, grade.gamma[i]);
        const tint = lerp(lerp(1, grade.shadowTint[i], sh), grade.highlightTint[i], hi);
        out[i] = c * tint;
        if (faced) {
            const keyTint = lerp(1, k >= 0 ? grade.highlightTint[i] : grade.shadowTint[i], Math.abs(k));
            faced[i] = c * lerp(tint, keyTint, grade.faceMix);
        }
    }
    const peak = Math.max(1, out[0], out[1], out[2]);
    const reference = [out[0] / peak, out[1] / peak, out[2] / peak];
    if (!faced) return reference;
    const facePeak = Math.max(1, ...faced);
    return faceGuard(faced.map(c => c / facePeak), reference);
}

// V6 / NE v0.67.1 S — outside the sun and moon path the sea stays cool and
// quiet in dark states: graded water is held at WATER_DAY_MAX_SATURATION (0.44)
// by day, WATER_NIGHT_MAX_SATURATION (0.52) on clear nights, and blends
// smoothly back to WATER_MAX_SATURATION (0.37) in storm.
// Sun glitter, the moon path and lamp reflections keep their own colour.
export const WATER_MAX_SATURATION = 0.37;
export const WATER_DAY_MAX_SATURATION = 0.44;
export const WATER_NIGHT_MAX_SATURATION = 0.52;

/** Effective V6 HSV saturation cap for a water mood (`{ night, storm }`). */
export function waterMaxSaturation(mood) {
    const night = Math.max(0, Math.min(1, Number(mood?.night) || 0));
    const storm = Math.max(0, Math.min(1, Number(mood?.storm) || 0));
    const clear = WATER_DAY_MAX_SATURATION + (WATER_NIGHT_MAX_SATURATION - WATER_DAY_MAX_SATURATION) * night;
    return clear + (WATER_MAX_SATURATION - clear) * storm;
}

/**
 * Pull `rgb` (0..1) toward its own Rec.709 luma just far enough that its HSV
 * saturation is at most `maxS`: luma and hue are kept, so a cool sea stays
 * cool (the sign of R−B never flips). The GLSL twin is `capSaturation` in
 * GpuWorldPolicy's GRADE_GLSL.
 */
export function capSaturation(rgb, maxS = WATER_MAX_SATURATION) {
    const hi = Math.max(rgb[0], rgb[1], rgb[2]);
    const spread = hi - Math.min(rgb[0], rgb[1], rgb[2]);
    if (hi <= 0 || spread <= maxS * hi) return rgb;
    const y = luma(rgb);
    const k = Math.max(0, Math.min(1, (maxS * y) / Math.max(1e-6, spread - maxS * (hi - y))));
    return [y + (rgb[0] - y) * k, y + (rgb[1] - y) * k, y + (rgb[2] - y) * k];
}

// Feeds without an atmosphere have no directional light or surface codes.
// Keep the clear-noon colours without requesting an occluder texture.
const noon = evaluateGrade({ minuteOfDay: gradeKeyMinute('noon') });
export const NEUTRAL_GRADE = Object.freeze({ ...noon, faceMix: 0, cacheKey: `${noon.cacheKey}|unfaced` });

/**
 * Blue-hour sequencing: the source-energy course (0 daylight, 1 settling,
 * 2 lamplight, 3 deep night) keyed to the same minutes as the grade keys, so
 * at dusk the ambient falls first (golden hour -> blue hour) and the lamps
 * take over second, and at dawn the ambient rises before the lamps drop.
 */
export function lampCourseAt(minuteOfDay, { sunriseShift = 0, sunsetShift = 0, goldenShift = sunsetShift } = {}) {
    const minute = ((finite(minuteOfDay) % DAY_MINUTES) + DAY_MINUTES) % DAY_MINUTES;
    const at = name => keyMinutes(GRADE_KEYFRAMES.find(key => key.name === name), sunriseShift, sunsetShift, goldenShift);
    const preDawn = at('pre-dawn');
    const sunrise = at('sunrise');
    const golden = at('golden-hour');
    const blue = at('blue-hour');
    if (minute >= blue + 60 || minute < preDawn) return 3;
    if (minute >= blue - 15) return 2;
    if (minute >= (golden + blue) / 2) return 1;
    if (minute < sunrise - 20) return 2;
    if (minute < sunrise + 30) return 1;
    return 0;
}

/**
 * D4 — the two `settling` windows of `lampCourseAt` in minutes of the day:
 * at dusk `[duskStart, duskEnd)` (golden/blue midpoint → blue hour − 15), at
 * dawn `[dawnStart, dawnEnd)` (sunrise − 20 → sunrise + 30). The street lamps
 * are lit from `duskStart` to `dawnEnd`; the Lamplighter's Round spreads
 * each lamp's own step across the start of the first and the end of the
 * second.
 */
export function lampSettlingWindows({ sunriseShift = 0, sunsetShift = 0, goldenShift = sunsetShift } = {}) {
    const at = name => keyMinutes(GRADE_KEYFRAMES.find(key => key.name === name), sunriseShift, sunsetShift, goldenShift);
    const sunrise = at('sunrise');
    const golden = at('golden-hour');
    const blue = at('blue-hour');
    return {
        duskStart: (golden + blue) / 2,
        duskEnd: blue - 15,
        dawnStart: sunrise - 20,
        dawnEnd: sunrise + 30,
    };
}

// The lamps' share of the pool gain: the lamp course's own share from the
// lamplight course on, nothing before it. J27 — the pre-dawn lamplight
// course (pre-dawn key to the dawn settling) keeps the deep night's whole
// share, so the pools hold their 23:00 strength until the round puts the
// lamps out; the dusk course keeps its step.
function lampCarry(minuteOfDay, shift) {
    const course = lampCourseAt(minuteOfDay, shift);
    if (course < 2) return 0;
    const minute = ((finite(minuteOfDay) % DAY_MINUTES) + DAY_MINUTES) % DAY_MINUTES;
    if (course === 2 && minute < lampSettlingWindows(shift).dawnStart) return 1;
    return course / 3;
}
