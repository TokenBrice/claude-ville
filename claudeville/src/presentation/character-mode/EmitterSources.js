// Cached emitter placements, masks and sidecars for the Canvas and GPU paths.
// The caches here own the derived images. Asset-manager companions are borrowed.
import { AMBIENT_GROUND_PROPS, DISTRICT_PROPS, SCENIC_POINT_PROPS } from '../../config/scenery.js';
import { canvasPixelCount, releaseCanvasBackingStore } from './CanvasBudget.js';
import { tileToWorld } from './Projection.js';

let cacheProps = null;

/** Cache-layer (terrain-baked) prop placements, in the bake's order. */
export function cacheLayerProps() {
    if (cacheProps) return cacheProps;
    const out = [];
    const push = (id, tileX, tileY) => {
        const world = tileToWorld(tileX, tileY);
        out.push({ id, tileX, tileY, x: world.x, y: world.y });
    };
    for (const prop of AMBIENT_GROUND_PROPS) push(`prop.${prop.type}`, prop.tileX, prop.tileY);
    for (const prop of DISTRICT_PROPS) if (prop.layer === 'cache') push(prop.id, prop.tileX, prop.tileY);
    for (const prop of SCENIC_POINT_PROPS) if (prop.layer === 'cache') push(prop.id, prop.tileX, prop.tileY);
    cacheProps = Object.freeze(out);
    return cacheProps;
}

// D4 — a street lantern's glass lights when the Lamplighter's Round reaches
// its tile (the shared lamp clock where the renderer has no round).
export function lanternGate(renderer, prop) {
    if (renderer.villageLampsLit?.() !== true) return 0;
    const lit = renderer.lampRoundLit?.();
    return typeof lit === 'function' ? Number(lit(prop.tileX, prop.tileY) === true) : 1;
}

export function hasEmissiveSidecar(assets, id) {
    return assets?.getEntry?.(id)?.emissiveSidecar === true;
}

// Each asset manager owns one request per sprite and channel. Retrying on
// demand avoids timers surviving a suspended or disposed renderer.
const sidecars = new Map();
export function sidecarFor(assets, id, channel, albedo = null) {
    const companion = assets.getCompanion?.(id, channel);
    if (companion) return companion;
    if (assets.getEntry && !assets.getEntry(id)?.[`${channel}Sidecar`]) return null;
    let cache = sidecars.get(assets);
    if (!cache || cache.version !== assets.assetVersion) {
        cache = { version: assets.assetVersion, entries: new Map() };
        sidecars.set(assets, cache);
    }
    const key = `${channel}|${id}`;
    const previous = cache.entries.get(key);
    if (previous?.ready) return previous.ready;
    if (previous?.loading || previous?.retryAt > Date.now()) return null;
    const src = (albedo || assets.get?.(id))?.src;
    if (typeof src !== 'string' || !/\.png(?=[?#]|$)/.test(src) || typeof Image === 'undefined') return null;
    const image = new Image();
    const request = { loading: image, delay: Math.min(30000, (previous?.delay || 500) * 2) };
    cache.entries.set(key, request);
    image.onload = () => {
        request.loading = null;
        request.ready = image;
    };
    image.onerror = () => {
        request.loading = null;
        request.retryAt = Date.now() + request.delay;
    };
    image.src = src.replace(/\.png(?=[?#]|$)/, `.${channel}.png`);
    return null;
}

export function emissiveSidecarFor(assets, id) {
    return sidecarFor(assets, id, 'emissive');
}

const waterMaps = new Map();

export function waterMaterialMap(image, key) {
    const cached = waterMaps.get(key);
    if (cached !== undefined) return cached;
    if (typeof document === 'undefined' || !image?.width) return null;
    const canvas = document.createElement('canvas');
    canvas.width = image.width;
    canvas.height = image.height;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(image, 0, 0);
    const px = ctx.getImageData(0, 0, canvas.width, canvas.height);
    let water = 0;
    for (let i = 0; i < px.data.length; i += 4) {
        const [r, g, b, a] = [px.data[i], px.data[i + 1], px.data[i + 2], px.data[i + 3]];
        const isWater = a > 0 && b > r + 30 && b >= g;
        px.data[i] = isWater ? 8 : 0;
        px.data[i + 1] = 0;
        px.data[i + 2] = 0;
        px.data[i + 3] = isWater ? 255 : 0;
        if (isWater) water++;
    }
    ctx.putImageData(px, 0, 0);
    const map = water ? canvas : null;
    if (!map) releaseCanvasBackingStore(canvas);
    waterMaps.set(key, map);
    return map;
}

// The record's source: the drawn sprite (authored or its winter state) cut
// to a mask's texels (the water map, or a bridge's flame sidecar), one
// canvas per record, rebuilt when its texture key changes.
const maskedSources = new Map();

export function maskedSource(source, mask, recordKey, textureKey) {
    const cached = maskedSources.get(recordKey);
    if (cached?.textureKey === textureKey) return cached.canvas;
    const canvas = document.createElement('canvas');
    canvas.width = mask.width;
    canvas.height = mask.height;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(source, 0, 0);
    ctx.globalCompositeOperation = 'destination-in';
    ctx.drawImage(mask, 0, 0);
    releaseCanvasBackingStore(cached?.canvas);
    maskedSources.set(recordKey, { textureKey, canvas });
    return canvas;
}

// The Canvas cut and both resident backends use the same flipped mask and world origin.
export function farmBridgeFlames(renderer) {
    const placement = renderer._litFarmBridgePlacement?.();
    if (!placement) return null;
    const { id, img, dims: { w, h }, x, y } = placement;
    const assets = renderer.assets;
    if (!hasEmissiveSidecar(assets, id)) return null;
    const sidecar = emissiveSidecarFor(assets, id);
    if (!sidecar) return null;
    const winter = img !== assets.get(id);
    const key = 'bridge-emitter:north-farm-bridge';
    const textureKey = `bridge-emitter:${id}:mirror:${assets.assetVersion || 0}${winter ? `:${renderer.propWinter?.key}` : ''}`;
    const flipped = mirroredBridgeFlames(img, sidecar, w, h, key, textureKey);
    return { key, textureKey, source: flipped.albedo, sidecar: flipped.emissive, x, y, w, h };
}

const mirroredBridgeCache = new Map();
function mirroredBridgeFlames(source, sidecar, w, h, key, textureKey) {
    const cached = mirroredBridgeCache.get(key);
    if (cached?.textureKey === textureKey) return cached;
    const flip = (img) => {
        const c = document.createElement('canvas');
        c.width = w;
        c.height = h;
        const ctx = c.getContext('2d', { willReadFrequently: true });
        ctx.translate(w, 0);
        ctx.scale(-1, 1);
        ctx.drawImage(img, 0, 0);
        return c;
    };
    const emissive = flip(sidecar);
    const albedo = flip(source);
    const aCtx = albedo.getContext('2d', { willReadFrequently: true });
    aCtx.setTransform(1, 0, 0, 1, 0, 0);
    aCtx.globalCompositeOperation = 'destination-in';
    aCtx.drawImage(emissive, 0, 0);
    const entry = { textureKey, albedo, emissive };
    releaseCanvasBackingStore(cached?.albedo);
    releaseCanvasBackingStore(cached?.emissive);
    mirroredBridgeCache.set(key, entry);
    return entry;
}

function* sourceCanvases() {
    for (const { canvas } of maskedSources.values()) yield canvas;
    for (const { albedo, emissive } of mirroredBridgeCache.values()) {
        yield albedo;
        yield emissive;
    }
    yield* waterMaps.values();
}

export function emitterSourcePixels() {
    let pixels = 0;
    for (const canvas of sourceCanvases()) pixels += canvasPixelCount(canvas);
    for (const cache of sidecars.values()) {
        for (const entry of cache.entries.values()) pixels += canvasPixelCount(entry.ready);
    }
    return pixels;
}

export function releaseEmitterSources() {
    for (const canvas of sourceCanvases()) releaseCanvasBackingStore(canvas);
    maskedSources.clear();
    mirroredBridgeCache.clear();
    waterMaps.clear();
    for (const cache of sidecars.values()) {
        for (const { loading } of cache.entries.values()) {
            if (loading) loading.onload = loading.onerror = null;
        }
    }
    sidecars.clear();
}
