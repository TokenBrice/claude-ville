const { zoneCoordinates } = require('../src/config/zoneCoordinates.js');

const HOUR_MS = 60 * 60_000;
const RETRY_MS = 60_000;
const MAX_STALE_MS = 3 * HOUR_MS;
const MAX_BYTES = 64 * 1024;
const HOURLY_FIELDS = ['weather_code', 'cloud_cover', 'precipitation', 'snowfall', 'wind_speed_10m', 'wind_direction_10m', 'visibility'];
const OPTIONAL_FIELDS = ['temperature_2m', 'snow_depth'];
// The WMO codes understood by VillageWeather.forecastKnot.
const WEATHER_CODES = new Set([0, 1, 2, 3, 45, 48, 51, 53, 55, 56, 57, 61, 63, 65, 66, 67,
  71, 73, 75, 77, 80, 81, 82, 85, 86, 95, 96, 97, 99]);
const PAST_HOURS = 72;
const FORECAST_HOURS = 48;

function readHourly(hourly) {
  const time = hourly?.time;
  if (!Array.isArray(time) || time.length !== PAST_HOURS + FORECAST_HOURS
      || !Array.from(time).every((at, i) => Number.isSafeInteger(at) && at > 0 && at < 8.64e12
        && (i === 0 || at === time[i - 1] + 3600))) return null;

  const result = { time };
  for (const field of HOURLY_FIELDS) {
    const values = hourly[field];
    if (!Array.isArray(values) || values.length !== time.length
        || !Array.from(values).every(value => value === null || Number.isFinite(value))) return null;
    result[field] = values;
  }
  const temps = hourly.temperature_2m;
  result.temperature_2m = Array.isArray(temps) && temps.length === time.length
    && Array.from(temps).every(value => value === null || (Number.isFinite(value) && value >= -90 && value <= 60))
    ? temps : null;
  const depths = hourly.snow_depth;
  if (Array.isArray(depths) && depths.length === time.length
      && Array.from(depths).every(value => value === null || (Number.isFinite(value) && value >= 0))) {
    result.snow_depth = depths;
  }
  // A partial weather-code column must never displace a usable forecast.
  return result.weather_code.every(code => WEATHER_CODES.has(code))
    ? result : null;
}

// Only compare the intersection of two validated, evenly spaced UTC series.
// A gap in the new window must not turn a known warm hour into calendar frost.
function losesTemperatures(previous, next) {
  const offset = (next.time[0] - previous.time[0]) / 3600;
  return previous.temperature_2m?.some((value, i) => Number.isFinite(value)
    && i >= offset && i - offset < next.time.length && !Number.isFinite(next.temperature_2m?.[i - offset]));
}

async function downloadForecast(site, fetchImpl) {
  const url = new URL('https://api.open-meteo.com/v1/forecast');
  url.search = new URLSearchParams({
    latitude: site.lat,
    longitude: site.lon,
    hourly: [...HOURLY_FIELDS, ...OPTIONAL_FIELDS].join(','),
    timeformat: 'unixtime',
    past_hours: PAST_HOURS,
    forecast_hours: FORECAST_HOURS,
  });
  const response = await fetchImpl(url, { redirect: 'error', signal: AbortSignal.timeout(5000) });
  if (!response.ok || Number(response.headers.get('content-length')) > MAX_BYTES) {
    await response.body?.cancel();
    return null;
  }
  if (!response.body) return null;
  const chunks = [];
  let bytes = 0;
  for await (const chunk of response.body) {
    bytes += chunk.length;
    if (bytes > MAX_BYTES) return null;
    chunks.push(chunk);
  }
  return readHourly(JSON.parse(Buffer.concat(chunks, bytes)).hourly);
}

function createVillageWeather({
  now = Date.now,
  getZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone,
  fetchImpl = globalThis.fetch,
} = {}) {
  // Each timezone owns its pending request. A late response from the
  // previous zone cannot overwrite or delay the new city's forecast.
  let active = null;

  async function refresh(state) {
    try {
      const site = zoneCoordinates(state.zone);
      const hourly = site && await downloadForecast(site, fetchImpl);
      const previous = state.cached;
      const valid = previous && now() - previous.fetchedAt <= MAX_STALE_MS;
      if (hourly && !(valid && losesTemperatures(previous.hourly, hourly))) {
        state.cached = { fetchedAt: now(), hourly };
        state.refreshAt = state.cached.fetchedAt + HOUR_MS;
        return;
      }
    } catch {
      // Preserve the last complete forecast through a transient outage.
    }
    state.refreshAt = now() + RETRY_MS;
  }

  return async function getForecast() {
    const zone = getZone();
    if (!active || active.zone !== zone) active = { zone, cached: null, refreshAt: 0, pending: null };
    const state = active;
    if (!state.pending && now() >= state.refreshAt) {
      state.pending = refresh(state).finally(() => { state.pending = null; });
    }
    await state.pending;
    // The original caller must follow the switch too, even if no other
    // tab polled while the old request was pending.
    if (state !== active || state.zone !== getZone()) return getForecast();
    const current = state.cached;
    return {
      zone: state.zone,
      fetchedAt: current?.fetchedAt ?? null,
      hourly: current && now() - current.fetchedAt <= MAX_STALE_MS ? current.hourly : null,
      refreshAt: state.refreshAt,
    };
  };
}

module.exports = { readHourly, createVillageWeather, getForecast: createVillageWeather() };
