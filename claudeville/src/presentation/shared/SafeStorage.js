export function storageGet(storage, key) {
    try { return storage?.getItem(key) ?? null; } catch { return null; }
}

export function storageSet(storage, key, value) {
    try {
        storage?.setItem(key, value);
        return Boolean(storage);
    } catch {
        return false;
    }
}
