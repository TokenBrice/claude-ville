export function isMobileProfile() {
    return globalThis.document?.documentElement?.dataset?.cvProfile === 'mobile';
}
