// claudeville/src/presentation/character-mode/GroundState.js
//
// C-W2 — the ground remembers the weather (plan 5.2 of
// the Waking Isle plan). One pure function of
// (local date, minute, timeline inputs):
//
//   groundStateAt(date, options) → { wetness, puddles, snowCover, thaw, frost }
//
// integrated only from the village's own timeline history, read through
// AtmosphereState.weatherHistorySampler, so it survives reloads and reduced
// motion and never reads agent, mood or director state (V3). Memoized per
// 10-minute bucket: the state steps at most six times an hour and a reload at
// the same minute returns the same values.
//
//   wetness    a capped reservoir over the last six hours, stepped every
//              5 minutes: rain above PRECIPITATING fills it by
//              precip·dt / WET_GAIN_MINUTES (about 20 minutes of 0.68 rain
//              fill it),
//              it drains WET_DRAIN_PER_MINUTE every step and holds at most
//              WET_CAP, clamped to 1. Draining is linear and the cap is
//              small, so however long it rained a road is puddled half an
//              hour after the rain stops, down to its deepest puddle cores
//              at 75 minutes and dry about two hours after. Snow feeds
//              snowCover. Its phase comes from the forecast or the calendar.
//   puddles    smoothstep(0.35, 0.7, wetness).
//   snowCover  Real-Sky carries the midnight cover into overlapping forecasts,
//              using measured depth on cold start. Above freezing, snow melts
//              instead of settling. Modeled snow takes
//              one continuous path since 00:00 on 1 December (M9 winter
//              opens with bare ground), stepped every 10 minutes: real
//              winter snowfall (precipitation above SNOWFALL_ON; overcast
//              drizzle flurries do not settle) adds
//              SNOW_GAIN_PER_HOUR·precip; it melts SNOW_MELT_PER_HOUR in
//              every non-winter hour and SNOW_SUN_MELT_PER_HOUR on winter
//              afternoons 11:00–16:00 that are dry and not overcast, so a
//              snowfall thaws through the quarters over a few days; clamped to
//              [0, 1]. The cover at each midnight is memoized per date, so
//              a day integrates once and the cover changes only by snowfall
//              or melt (never at a window edge). Snow lies only after it
//              snowed.
//   thaw       the current melt rate on lying snow, for roof drips (0..1).
//   frost      the night's rime in quarters, 4 → 0 (BI-5). From November to
//              February a clear, dry night (clear at the reading and two
//              hours before it, from 22:00) rimes the grass: 4 through the
//              night and until the sun clears FROST_MELT_ELEVATIONS[0] after
//              sunrise, then one quarter less at each further step of the
//              sun's elevation, and none from the last step or solar noon.
//              Through the morning the reading is the night's own, at
//              sunrise; rain or snow falling now melts it. The sun is the
//              snapshot's real one (`atmosphere.solar`: sunrise, solar noon
//              and elevation now, through `groundOptionsFor`), so the melt
//              keeps the real day; never a fixed hour. GroundBake keeps the
//              rime by quarter where the RakingLight casts lie and hard
//              against walls (FrostMelt.js), so it melts from the sunny side.
//
// `rainClearedMinutesAgo` reads the same history for the after-rain rainbow
// (5.8): minutes since the timeline went from rain to clearing, or null.

import { localDateKey, nightRainOn, weatherHistorySampler } from './AtmosphereState.js';

export const GROUND_BUCKET_MINUTES = 10;
// 10 (was 30): a street under steady rain is wet along its drying order
// within about 15 minutes instead of an hour (GW-1 reads this history).
const WET_GAIN_MINUTES = 10;
const WET_DRAIN_PER_MINUTE = 0.008;
const WET_CAP = 1.1;
const PUDDLE_ON = 0.35;
const PUDDLE_FULL = 0.7;
const SNOW_GAIN_PER_HOUR = 0.5;
const FULL_SNOW_DEPTH_M = 0.10; // Ten centimetres covers the village art.
const SNOW_MELT_PER_HOUR = 0.02;
// A dry, not overcast winter afternoon (11:00–16:00) thaws faster in the sun:
// a full cover lasts about two such afternoons. 0.10 (was 0.06) since the
// night rain (WX-1) made winter snowfall more frequent: snow then lies on
// about three winter hours in four instead of nine in ten.
const SNOW_SUN_MELT_PER_HOUR = 0.10;
// Precipitation that settles as snow: rain- and storm-strength winter
// weather, not the 0.04 drizzle of an overcast day.
const SNOWFALL_ON = 0.18;
// The weather layer's own threshold: above it WeatherRenderer draws rain (or
// snow in winter).
export const PRECIPITATING = 0.02;

// EN-4 / EY-4 — use the forecast phase when present, or the modeled calendar.
export function precipitationIsFrozen(monthIndex, weather) {
    return weather?.frozen ?? isWinterMonth(monthIndex);
}

function snapshotMonth(atmosphere) {
    const date = atmosphere?.effectiveDate;
    return date instanceof Date && !Number.isNaN(date.getTime()) ? date.getMonth() : -1;
}

// One answer per atmosphere snapshot, shared by every consumer.
const _liquidMemo = new WeakMap();

/** The liquid precipitation (0..1) of `weather` under snapshot `atmosphere`'s date. */
export function liquidPrecipitation(atmosphere, weather = atmosphere?.weather) {
    const own = atmosphere && typeof atmosphere === 'object' && weather === atmosphere.weather;
    if (own && _liquidMemo.has(atmosphere)) return _liquidMemo.get(atmosphere);
    const liquid = !weather || precipitationIsFrozen(snapshotMonth(atmosphere), weather)
        ? 0
        : clamp01(Number(weather.precipitation ?? weather.intensity) || 0);
    if (own) _liquidMemo.set(atmosphere, liquid);
    return liquid;
}

/** Whether settling snow falls in month `monthIndex` (0..11) under `weather`. */
export function snowfallOn(monthIndex, weather) {
    return !(weather?.temperatureC > 0) && precipitationIsFrozen(monthIndex, weather) && (Number(weather?.precipitation) || 0) > SNOWFALL_ON;
}
// Minimum precipitation that counts as rain for the rainbow.
const RAIN_ON = SNOWFALL_ON;
const RAINBOW_WINDOW_MINUTES = 20;

const DAY_MINUTES = 24 * 60;
const WET_STEP_MINUTES = 5;
const WET_HISTORY_MINUTES = 6 * 60;
const SNOW_STEP_MINUTES = 10;
const FROST_START = 22 * 60;
// EY-5 — the night's rime rises a quarter per FROST_RISE_MINUTES from
// FROST_START (1 at 22:00, 2 at 23:00, 3 at midnight, whole at 01:00).
const FROST_RISE_MINUTES = 60;
// BI-5 — the sun's elevations (degrees) at which the rime steps down a
// quarter after sunrise: whole until the first; the sunlit lawn clears over
// the next two while the dawn casts still lie long across it; shade and its
// edges only from the third; gone at the last (or at solar noon, wherever
// the sun stays low).
export const FROST_MELT_ELEVATIONS = Object.freeze([2, 5, 8, 18]);
// A snapshot without the real sun (`atmosphere.solar`, older fixtures):
// the default day's sunrise and noon, its noon elevation a winter mean.
export const FROST_FALLBACK_SUN = Object.freeze({ sunriseMinute: 360, solarNoonMinute: 750, noonElevationDeg: 24 });
const MELT_START = 11 * 60;
const MELT_END = 16 * 60;
const MEMO_MAX = 8;
const SNOW_DAY_MEMO_MAX = 512;

const _groundMemo = new Map();
const _idyllicGroundMemo = new Map();
const _rainbowMemo = new Map();
const _snowDayMemo = new Map();
const _latestSnowTimeline = new Map();
const forecastIds = new WeakMap();
let forecastId = 0;

function clamp01(value) {
    return value <= 0 ? 0 : value >= 1 ? 1 : value;
}

function smoothstep(edge0, edge1, value) {
    const t = clamp01((value - edge0) / (edge1 - edge0));
    return t * t * (3 - 2 * t);
}

function isWinterMonth(monthIndex) {
    return monthIndex === 11 || monthIndex === 0 || monthIndex === 1;
}

// BI-5 — frost mornings run from November to February.
export function isFrostMonth(monthIndex) {
    return monthIndex === 10 || isWinterMonth(monthIndex);
}

function minuteOfDay(date) {
    return date.getHours() * 60 + date.getMinutes() + date.getSeconds() / 60;
}

function dateKey(date) {
    return `${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}`;
}

function remember(memo, key, value) {
    memo.set(key, value);
    if (memo.size > MEMO_MAX) memo.delete(memo.keys().next().value);
    return value;
}

function timelineKey(options) {
    const knots = options.timelineKnots
        ? options.timelineKnots.map(k => [k.minute, k.type, k.precipitation, k.cloudCover, k.temperatureC].join(':')).join(',')
        : '';
    // WX-1 — the date-seeded weather differs with the night-rain switch;
    // pinned knots do not.
    const nightRain = knots || nightRainOn() ? '' : '|wx0';
    const days = options.forecast?.days;
    if (days && !forecastIds.has(days)) forecastIds.set(days, ++forecastId);
    const forecast = days ? `|forecast:${forecastIds.get(days)}` : '';
    const idyllic = options.idyllic ? '|idyllic' : '';
    return `${options.timelineMode || 'auto'}|${options.seedOverride ?? ''}|${knots}${nightRain}${forecast}${idyllic}`;
}

function historyKey(date, minute, options) {
    return `${dateKey(date)}|${minute}|${timelineKey(options)}`;
}

// History reader over [00:00 two days ago, today]: `at(t)` takes absolute
// minutes from that midnight, so today's minute m is t = 2·1440 + m.
function historyReader(date, options) {
    const days = [];
    for (let back = 2; back >= 0; back--) {
        const day = new Date(date.getFullYear(), date.getMonth(), date.getDate() - back);
        days.push({ month: day.getMonth(), sample: weatherHistorySampler(day, options) });
    }
    return {
        at(t) {
            const index = Math.max(0, Math.min(2, Math.floor(t / DAY_MINUTES)));
            const day = days[index];
            return { month: day.month, minute: t - index * DAY_MINUTES, weather: day.sample(t - index * DAY_MINUTES) };
        },
    };
}

function sunnyAfternoon(minute, weather) {
    return minute >= MELT_START && minute < MELT_END
        && (Number(weather.precipitation) || 0) <= PRECIPITATING
        && (Number(weather.cloudCover) || 0) < 0.8;
}

// Actual above-freezing air melts snow even in shade. In modeled winter
// the clear afternoon is the only heat source.
function meltRate(month, minute, weather) {
    const measured = Number.isFinite(weather.temperatureC);
    if (measured && weather.temperatureC <= 0) return 0;
    const sun = isWinterMonth(month) && sunnyAfternoon(minute, weather) ? SNOW_SUN_MELT_PER_HOUR : 0;
    if (measured) return Math.max(sun, Math.min(0.5, SNOW_MELT_PER_HOUR * weather.temperatureC));
    return isWinterMonth(month) ? sun : SNOW_MELT_PER_HOUR;
}

function clearNight(weather) {
    return !(weather.temperatureC > 0) && (Number(weather.precipitation) || 0) <= PRECIPITATING && (Number(weather.cloudCover) || 0) < 0.4;
}

function finiteOr(value, fallback) {
    const number = Number(value);
    return Number.isFinite(number) ? number : fallback;
}

/**
 * BI-5 — the sun the rime melts by, from a snapshot: the real sun's
 * `{ sunriseMinute, solarNoonMinute, elevationDeg }` (`atmosphere.solar`,
 * local minutes and true degrees), else FROST_FALLBACK_SUN with its
 * elevation on a sine arc from sunrise to noon.
 */
export function frostSunFor(atmosphere) {
    const solar = atmosphere?.solar;
    const sunriseMinute = finiteOr(solar?.sunriseMinute, FROST_FALLBACK_SUN.sunriseMinute);
    const solarNoonMinute = finiteOr(solar?.solarNoonMinute, FROST_FALLBACK_SUN.solarNoonMinute);
    let elevationDeg = finiteOr(solar?.elevationDeg, NaN);
    if (!Number.isFinite(elevationDeg)) {
        const minute = finiteOr(atmosphere?.clock?.minuteOfDay, NaN);
        elevationDeg = Number.isFinite(minute) ? fallbackElevation(minute, sunriseMinute, solarNoonMinute) : 0;
    }
    return { sunriseMinute, solarNoonMinute, elevationDeg };
}

function fallbackElevation(minute, sunriseMinute, solarNoonMinute) {
    const span = Math.max(1, solarNoonMinute - sunriseMinute);
    const t = (minute - sunriseMinute) / span;
    if (t <= 0) return 0;
    return FROST_FALLBACK_SUN.noonElevationDeg * Math.sin(Math.PI / 2 * Math.min(1, t));
}

/**
 * EY-5 — whether local `minute` lies in the night's rising rime (22:00 to
 * 01:00), when the frost quarter grows instead of melting.
 */
export function frostRisingAt(minute) {
    return frostRiseQuarter(minute) < 4;
}

function frostRiseQuarter(minute) {
    const since = (minute - FROST_START + DAY_MINUTES) % DAY_MINUTES;
    return since < 3 * FROST_RISE_MINUTES ? 1 + Math.floor(since / FROST_RISE_MINUTES) : 4;
}

/**
 * BI-5 — the frost clock at local `minute` under `sun` (`frostSunFor`):
 * rising 1 → 4 from FROST_START (EY-5, one quarter an hour), 4 through the
 * night and until the sun clears the first of FROST_MELT_ELEVATIONS, one
 * quarter less per step it has climbed past, 0 from the last step, from
 * solar noon and through the afternoon.
 */
export function frostMeltQuarter(sun, minute) {
    const sunrise = finiteOr(sun?.sunriseMinute, FROST_FALLBACK_SUN.sunriseMinute);
    const noon = finiteOr(sun?.solarNoonMinute, FROST_FALLBACK_SUN.solarNoonMinute);
    if (minute >= FROST_START || minute < sunrise) return Math.min(4, frostRiseQuarter(minute));
    if (minute >= noon) return 0;
    const elevation = finiteOr(sun?.elevationDeg, fallbackElevation(minute, sunrise, noon));
    let quarter = 4;
    for (const step of FROST_MELT_ELEVATIONS) if (elevation >= step) quarter--;
    return quarter;
}

/**
 * EY-5 — whether a ground state's frost is the night's rising rime (its
 * quarter growing on the GW-3 patch field) rather than the dawn melt.
 */
export function frostRisingOf(ground) {
    const frost = frostQuarterOf(ground);
    return frost > 0 && frost < 4 && ground?.frostRising === true;
}

/** The terrain's frost quarter (0–4) of a ground state. */
export function frostQuarterOf(ground) {
    const frost = Math.round(Number(ground?.frost) || 0);
    return frost <= 0 ? 0 : frost >= 4 ? 4 : frost;
}

// One day of the snow path from `snow` at its 00:00, stepping t = 0, 10, …
// up to and including `untilMinute`.
function stepSnowDay(snow, day, sample, untilMinute) {
    const month = day.getMonth();
    for (let t = 0; t <= untilMinute; t += SNOW_STEP_MINUTES) {
        const weather = sample(t);
        const precip = Number(weather.precipitation) || 0;
        if (snowfallOn(month, weather)) {
            snow = Math.min(1, snow + precip * SNOW_GAIN_PER_HOUR * (SNOW_STEP_MINUTES / 60));
        } else if (snow > 0) {
            const melt = meltRate(month, t, weather);
            snow = Math.max(0, snow - melt * (SNOW_STEP_MINUTES / 60));
        }
    }
    return snow;
}

// Only the first midnight can inherit an earlier window's integration.
// Recompute every overlapping hour from the new readings, including melt.
// The server's city and the local calendar must both match.
function forecastSnowSeed(day, forecast, tkey) {
    const first = forecast.days[localDateKey(day)]?.[0];
    if (!first) return 0;
    const localZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const zone = `${forecast.zone ?? localZone}|${localZone}`;
    const previous = _latestSnowTimeline.get(zone);
    const at = forecast.fetchedAt;
    if (Number.isFinite(at) && (!previous || previous.at < at)) {
        remember(_latestSnowTimeline, zone, { at, tkey });
        if (previous) {
            const cover = _snowDayMemo.get(`${previous.tkey}|${dateKey(day)}`);
            if (cover !== undefined) return cover;
        }
    }
    return clamp01((first.snowDepthM ?? 0) / FULL_SNOW_DEPTH_M);
}

function rememberMidnight(tkey, day, snow) {
    _snowDayMemo.set(`${tkey}|${dateKey(day)}`, snow);
    if (_snowDayMemo.size > SNOW_DAY_MEMO_MAX) _snowDayMemo.delete(_snowDayMemo.keys().next().value);
}

// Modeled cover starts on 1 December and runs through March. Forecast
// history can add snowfall outside that span. Each midnight is memoized.
function snowAtMidnight(date, options) {
    const month = date.getMonth();
    const inModeledSpan = month < 3 || month === 11;
    const days = options.forecast?.days;
    if (!inModeledSpan && !days) return 0;
    const start = new Date(date.getFullYear() - (month < 3 ? 1 : 0), 11, 1);
    const tkey = timelineKey(options);
    const pending = [];
    let day = new Date(date.getFullYear(), date.getMonth(), date.getDate());
    let snow = 0;
    while (days || day > start) {
        const known = _snowDayMemo.get(`${tkey}|${dateKey(day)}`);
        if (known !== undefined) {
            snow = known;
            break;
        }
        const previous = new Date(day.getFullYear(), day.getMonth(), day.getDate() - 1);
        // Never seed a real forecast with simulated snow from beyond its history.
        if (days && !days[localDateKey(previous)]) {
            snow = forecastSnowSeed(day, options.forecast, tkey);
            rememberMidnight(tkey, day, snow);
            break;
        }
        pending.push(day);
        day = previous;
    }
    for (let i = pending.length - 1; i >= 0; i--) {
        snow = stepSnowDay(snow, day, weatherHistorySampler(day, options), DAY_MINUTES - SNOW_STEP_MINUTES);
        day = pending[i];
        rememberMidnight(tkey, day, snow);
    }
    return snow;
}

function snowCoverAt(date, bucket, options) {
    const start = snowAtMidnight(date, options);
    const month = date.getMonth();
    if (start <= 0 && !isWinterMonth(month) && !options.forecast) return 0;
    return stepSnowDay(start, date, weatherHistorySampler(date, options), bucket);
}

/**
 * The timeline inputs of an atmosphere snapshot (`atmosphere.timeline`: seed
 * override, fixed/auto mode, pinned QA knots, forecast), so history readers integrate
 * exactly what the live weather resolved from.
 */
export function groundOptionsFor(atmosphere) {
    const timeline = atmosphere?.timeline || null;
    return {
        seedOverride: timeline?.seedOverride ?? null,
        timelineMode: timeline?.mode || 'auto',
        timelineKnots: timeline?.knots || null,
        forecast: timeline?.forecast || null,
        idyllic: Boolean(timeline?.idyllic || atmosphere?.weatherSource?.kind === 'idyllic'),
        // BI-5 — the frost melts by the snapshot's own sun.
        sun: frostSunFor(atmosphere),
    };
}

/**
 * C-W2 ground state for `date` (its local minute, or `options.minute`).
 * `options`: `{ seedOverride, timelineMode, timelineKnots, forecast, idyllic }` —
 * the same timeline inputs as the live snapshot (`atmosphere.timeline`) — and the
 * frost's `sun` (`frostSunFor`; the fallback sun when omitted).
 */
export function groundStateAt(date, options = {}) {
    const minute = Number.isFinite(options.minute) ? options.minute : minuteOfDay(date);
    const bucket = Math.floor(minute / GROUND_BUCKET_MINUTES) * GROUND_BUCKET_MINUTES;
    if (options.idyllic === true) {
        let dry = _idyllicGroundMemo.get(bucket);
        if (!dry) {
            dry = Object.freeze({
                wetness: 0,
                puddles: 0,
                snowCover: 0,
                thaw: 0,
                frost: 0,
                frostRising: false,
                bucketMinute: bucket,
            });
            _idyllicGroundMemo.set(bucket, dry);
        }
        return dry;
    }
    const sun = options.sun || { ...FROST_FALLBACK_SUN, elevationDeg: fallbackElevation(minute, FROST_FALLBACK_SUN.sunriseMinute, FROST_FALLBACK_SUN.solarNoonMinute) };
    const sunrise = Math.round(finiteOr(sun.sunriseMinute, FROST_FALLBACK_SUN.sunriseMinute));
    const melt = frostMeltQuarter(sun, minute);
    const rising = frostRisingAt(minute);
    const key = `${historyKey(date, bucket, options)}|r${sunrise}|f${melt}${rising ? 'r' : ''}`;
    const cached = _groundMemo.get(key);
    if (cached) return cached;

    const history = historyReader(date, options);
    const now = 2 * DAY_MINUTES + bucket;

    let wet = 0;
    for (let t = now - WET_HISTORY_MINUTES; t <= now; t += WET_STEP_MINUTES) {
        const { month, weather } = history.at(t);
        const precip = Number(weather.precipitation) || 0;
        const fill = precip > PRECIPITATING && !precipitationIsFrozen(month, weather)
            ? precip * (WET_STEP_MINUTES / WET_GAIN_MINUTES)
            : 0;
        wet = Math.max(0, Math.min(WET_CAP, wet + fill - WET_DRAIN_PER_MINUTE * WET_STEP_MINUTES));
    }
    const wetness = clamp01(wet);

    const snow = snowCoverAt(date, bucket, options);

    const today = history.at(now);
    // Meltwater belongs to the roof, independently of the street rain reservoir.
    const thaw = snow > 0 ? clamp01(meltRate(today.month, bucket, today.weather) / (2 * SNOW_SUN_MELT_PER_HOUR)) : 0;
    // Overnight rime is read at sunrise and steps down with the sun.
    // Warm air or precipitation clears it immediately.
    const cold = Number.isFinite(today.weather.temperatureC) ? today.weather.temperatureC <= 0 : isFrostMonth(today.month);
    let frost = 0;
    if (melt > 0 && cold && (Number(today.weather.precipitation) || 0) <= PRECIPITATING) {
        const reading = 2 * DAY_MINUTES + (bucket >= FROST_START ? bucket : Math.min(bucket, sunrise));
        if (clearNight(history.at(reading).weather) && clearNight(history.at(reading - 120).weather)) frost = melt;
    }

    return remember(_groundMemo, key, Object.freeze({
        wetness,
        puddles: smoothstep(PUDDLE_ON, PUDDLE_FULL, wetness),
        snowCover: snow,
        thaw,
        frost,
        // EY-5 — the rime is still rising (22:00–01:00), not melting.
        frostRising: rising && frost > 0 && frost < 4,
        bucketMinute: bucket,
    }));
}

/**
 * The snow-bake bucket (0 = bare, 1–4 = quarters): a bake happens only when
 * this changes, at most four times over a day's snowfall.
 */
export function snowBucketOf(snowCover) {
    const cover = Number(snowCover) || 0;
    return cover <= 0 ? 0 : Math.min(4, Math.ceil(cover * 4 - 1e-9));
}

/**
 * 5.8 — minutes (0–20) since the timeline went from rain to clearing at
 * `date`'s minute, or null (still raining, never rained, snow, or longer ago).
 */
export function rainClearedMinutesAgo(date, options = {}) {
    if (options.idyllic === true) return null;
    const minute = Math.floor(Number.isFinite(options.minute) ? options.minute : minuteOfDay(date));
    const key = historyKey(date, minute, options);
    if (_rainbowMemo.has(key)) return _rainbowMemo.get(key);
    const history = historyReader(date, options);
    const now = 2 * DAY_MINUTES + minute;
    let result = null;
    const current = history.at(now);
    if ((current.weather.frozen !== undefined || !isWinterMonth(current.month))
        && (Number(current.weather.precipitation) || 0) <= PRECIPITATING) {
        for (let t = now - 1; t >= now - RAINBOW_WINDOW_MINUTES; t--) {
            const { weather } = history.at(t);
            if ((Number(weather.precipitation) || 0) <= PRECIPITATING) continue;
            if (weather.frozen === true) break;
            // It precipitated at t: a rainbow only after real rain.
            for (let back = t; back >= t - 60; back -= 5) {
                const earlier = history.at(back).weather;
                if (earlier.frozen !== true && (Number(earlier.precipitation) || 0) > RAIN_ON) {
                    result = now - t;
                    break;
                }
            }
            break;
        }
    }
    return remember(_rainbowMemo, key, result);
}
