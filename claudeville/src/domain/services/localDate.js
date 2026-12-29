/**
 * Pure local-calendar date helpers shared across domain/application and server
 * spend accounting. Kept dependency-free so CommonJS server modules can load it
 * via Node's `require(esm)`.
 */

export function localDateParts(ts = Date.now()) {
    const date = ts instanceof Date ? ts : new Date(ts);
    return {
        year: date.getFullYear(),
        month: date.getMonth() + 1,
        day: date.getDate(),
    };
}

export function localDayKey(ts = Date.now()) {
    const { year, month, day } = localDateParts(ts);
    return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

export function startOfLocalDay(ts = Date.now()) {
    const { year, month, day } = localDateParts(ts);
    return new Date(year, month - 1, day).getTime();
}
