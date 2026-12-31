// What this browser build knows about its WebGPU world, across boots. Every
// helper survives a missing or throwing Storage. Local storage holds the last
// failed adapter request and the "it presented here" marker; session storage
// (this tab) holds the last GPU-crash reload and the direct-boot sentinel.
const OUTCOME_KEY = 'cv-webgpu-outcome';
const READY_KEY = 'cv-webgpu-ready';
const CRASH_RELOAD_KEY = 'cv-gpu-crash-reload-at';
const DIRECT_BOOT_KEY = 'cv-webgpu-boot';

// A second GPU crash inside this window never reloads the page again.
const CRASH_RELOAD_WINDOW_MS = 2 * 60 * 1000;

const userAgent = () => String(globalThis.navigator?.userAgent || '');

// Reading the Storage property itself can throw (blocked cookies).
function withStorage(name, use, fallback) {
    try {
        const storage = globalThis.window?.[name] ?? globalThis[name];
        return storage ? use(storage) : fallback;
    } catch {
        return fallback;
    }
}

function writeRecord(key, record) {
    return withStorage('localStorage', storage => {
        storage.setItem(key, JSON.stringify(record));
        return true;
    }, false);
}

const readRecord = key => withStorage('localStorage', storage => JSON.parse(storage.getItem(key) || 'null'), null);
const removeKey = (name, key) => withStorage(name, storage => storage.removeItem(key), undefined);

export const readWebGpuOutcome = () => readRecord(OUTCOME_KEY);

export function storeNoWebGpuAdapter(now = Date.now()) {
    return writeRecord(OUTCOME_KEY, { v: 2, webgpu: 'no-adapter', ua: userAgent(), at: now });
}

export const clearWebGpuOutcome = () => removeKey('localStorage', OUTCOME_KEY);

/** Whether this browser build has presented a WebGPU frame before. */
export function webGpuEverReady() {
    const record = readRecord(READY_KEY);
    return record?.v === 1 && record.ua === userAgent();
}

export function markWebGpuReady(now = Date.now()) {
    return writeRecord(READY_KEY, { v: 1, ua: userAgent(), at: now });
}

export const clearWebGpuReady = () => removeKey('localStorage', READY_KEY);

/** When this tab last reloaded after a GPU-process crash (epoch ms), or 0. */
export function gpuCrashReloadAt() {
    const at = withStorage('sessionStorage', storage => Number(storage.getItem(CRASH_RELOAD_KEY)), 0);
    return Number.isFinite(at) && at > 0 ? at : 0;
}

/**
 * Whether this GPU crash may reload the page, recorded when it may. A storage
 * that is missing, or throws on the read or the write, refuses: an unrecorded
 * reload could repeat for ever.
 */
export function claimGpuCrashReload(
    storage = withStorage('sessionStorage', own => own, null),
    now = Date.now(),
    windowMs = CRASH_RELOAD_WINDOW_MS,
) {
    try {
        const last = Number(storage.getItem(CRASH_RELOAD_KEY));
        if (last > 0 && now - last < windowMs) return false;
        storage.setItem(CRASH_RELOAD_KEY, String(now));
        return true;
    } catch {
        return false;
    }
}

export const directWebGpuBootArmed = () => withStorage('sessionStorage', storage => storage.getItem(DIRECT_BOOT_KEY) === 'direct', false);

/** False when it could not be recorded: a crash would then go unnoticed. */
export function armDirectWebGpuBoot() {
    return withStorage('sessionStorage', storage => {
        storage.setItem(DIRECT_BOOT_KEY, 'direct');
        return true;
    }, false);
}

export const clearDirectWebGpuBoot = () => removeKey('sessionStorage', DIRECT_BOOT_KEY);
