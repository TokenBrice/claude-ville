// Debug overrides are read once, before the shader modules and caches are built.
// Example before boot: globalThis.__cvSceneOptions = { receiverLights: false }.
// Draw and overlay switches also accept query overrides, e.g. ?overlayDirty=0&labelMemo=0.
const options = globalThis.__cvSceneOptions;
const query = new URLSearchParams(globalThis.location?.search || '');

// 'auto' keeps the 10 Hz lit-ground cache (wgpu/LitGroundCache.js) for the
// GPU-duty controller, 'on' uses it at any duty, 'off' never.
export function terrainCacheMode(value) {
    if (value === true || value === '1' || value === 'on') return 'on';
    return value === false || value === '0' || value === 'off' ? 'off' : 'auto';
}

export const sceneOptions = Object.freeze({
    overlayDirty: options?.overlayDirty !== false && query.get('overlayDirty') !== '0',
    labelMemo: options?.labelMemo !== false && query.get('labelMemo') !== '0',
    terrainMask: options?.terrainMask !== false,
    semanticRects: options?.semanticRects !== false,
    receiverLights: options?.receiverLights !== false,
    specialize: options?.specialize !== false,
    // One record per building layer where the scene pass tests per-pixel surface depth.
    unslicedBuildings: options?.unslicedBuildings !== false && query.get('unslicedBuildings') !== '0',
    // Records join an earlier compatible batch when nothing drawn between touches them.
    batchMerge: options?.batchMerge !== false && query.get('batchMerge') !== '0',
    terrainCache: terrainCacheMode(options?.terrainCache ?? query.get('terrainCache')),
});

const fullMask = new Uint32Array(8).fill(0xffffffff);
const emptyMask = new Uint32Array(8);

// A stale or externally supplied plane texture may not describe this ray range.
export function terrainMaskFor(record, terrain) {
    if (!terrain) return emptyMask;
    const planes = record?.terrainPlanes;
    const range = record?.surfaceOffset;
    if (!sceneOptions.terrainMask || planes?.width !== 40 || planes.height !== 40
        || !(planes.occupancy instanceof Uint32Array) || planes.occupancy.length !== 8 || !range
        || range[0] !== planes.minHeight || range[1] !== planes.maxHeight) return fullMask;
    return planes.occupancy;
}
