export function isMobileProfile() {
    return globalThis.document?.documentElement?.dataset?.cvProfile === 'mobile';
}

export function isStripProfile() {
    return globalThis.document?.documentElement?.dataset?.cvProfile === 'strip';
}
