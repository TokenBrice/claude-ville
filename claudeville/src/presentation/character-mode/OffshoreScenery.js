// claudeville/src/presentation/character-mode/OffshoreScenery.js
//
// W8.5a (AD-P2) — the offshore backdrop: sea stacks, a reef wreck, a far
// hamlet islet, a beacon rock and two far-shore silhouettes standing in the
// open sea past the map diamond (config/scenery.js OFFSHORE_SCENERY).
//
// They belong to the water, not to the island: one static sprite each. The
// far ones (the far shores and the western stacks, which no hull or hull
// reflection ever reaches) are drawn in the water pass in the list's explicit
// painter order (back to front), over the terrain bake and the open sea and
// under every island drawable, ground cue, haze and fog bank.
//
// Phase 2 Track 2B — the east-channel rocks the Harbor sails past
// (`DEPTH_SORTED_OFFSHORE_KEYS`: `prop.seaStack.a/b/c`, `prop.reefWreck`,
// `prop.beaconRock`) are depth-sorted standing drawables instead: DrawablePass
// emits one `offshore-prop` drawable each, sorted at its waterline foot, so a
// hull sailing north of a rock passes behind its spire, and a hull reflection
// (a ground record) never overpaints a rock tip in front of a hull. Neither
// kind enters the walk grid, the coast field, `_fullIslandWorldBox` or the
// camera content frame, so the opening shot and every route are unchanged.
//
//   Canvas (and hybrid PostFx): `drawOffshoreScenery` right after
//     `_drawTerrain` (WorldFrameRenderer), world transform applied, ground
//     entries only; the depth pass draws the standing ones
//     (`drawOffshoreStandingProp`) at the same integer world rect, 1x.
//   WebGPU and WebGL2: `offshoreSceneryRecords` from `buildGpuWorldRecords`,
//     `ground:offshore:*` records ordered right after `terrain:static`
//     (ground records never write painter depth), the same image at the same
//     integer world rect, graded, lit and hazed like every record; the
//     standing ones are `offshore:standing:*` records from their drawables
//     (`offshoreStandingRecord`), which write painter depth.
//
// CoastBake mirrors the sea stacks from `offshoreSceneryReflectionSources`,
// every placement whatever its layer, so the static reflections and the bake
// key never depend on which layer draws a rock.
//
// Static art only: no clock, no motion, no agent state (V3).

import { OFFSHORE_SCENERY } from '../../config/scenery.js';
import { releaseCanvasBackingStore } from './CanvasBudget.js';
import { materialClassId } from './MaterialRegistry.js';
import { tileToWorld } from './Projection.js';
import { paintSeaArch } from './LimestoneShore.js';

const OFFSHORE_RECORD_PREFIX = 'ground:offshore:';
const OFFSHORE_STANDING_PREFIX = 'offshore:standing:';
export const OFFSHORE_STANDING_KIND = 'offshore-prop';

// The OFFSHORE_SCENERY keys drawn as depth-sorted standing drawables: the
// east-channel rocks and wreck every eastern route bends round. The western
// stacks and the two far shores stay in the ground layer: no hull or hull
// reflection rect ever reaches them (harbor-water-bounds.test.mjs).
export const DEPTH_SORTED_OFFSHORE_KEYS = Object.freeze([
    'prop.seaStack.a',
    'prop.seaStack.b',
    'prop.seaStack.c',
    'prop.reefWreck',
    'prop.beaconRock',
]);
const DEPTH_SORTED = new Set(DEPTH_SORTED_OFFSHORE_KEYS);

const PLACEMENTS = Object.freeze(OFFSHORE_SCENERY.map((entry, order) => {
    const world = tileToWorld(entry.tileX, entry.tileY);
    const key = entry.key || entry.id;
    const depthSorted = entry.depthSorted === true || DEPTH_SORTED.has(key);
    return Object.freeze({
        id: entry.id,
        key,
        order,
        depthSorted,
        worldX: Math.round(world.x),
        worldY: Math.round(world.y),
        recordId: `${depthSorted ? OFFSHORE_STANDING_PREFIX : OFFSHORE_RECORD_PREFIX}${key}`,
    });
}));

// The northern arch is outside the navigable sea and the map diamond.
// Keep the harbor's obstacle list tied to its registered PNGs. Only the
// backdrop and the reflection pass need the extra world-space cutout.
export const SEA_ARCH_ID = 'limestoneArch';
const archFoot = tileToWorld(-5.75, 14.25);
const arch = Object.freeze({
    id: SEA_ARCH_ID, key: SEA_ARCH_ID, order: -1, depthSorted: false,
    worldX: archFoot.x, worldY: archFoot.y, recordId: OFFSHORE_RECORD_PREFIX + SEA_ARCH_ID,
});
const scenery = [arch, ...PLACEMENTS];
let archSprite;
let archBucket = 0;

function seaArchSprite(bucket = 0) {
    if (archSprite && archBucket === bucket) return archSprite;
    const image = globalThis.document?.createElement?.('canvas');
    if (!image?.getContext) return null;
    const w = 232, h = 116;
    image.width = w;
    image.height = h;
    const ctx = image.getContext('2d', { willReadFrequently: true });
    if (!ctx?.createImageData || !ctx.putImageData) return null;
    const pixels = ctx.createImageData(w, h);
    paintSeaArch((x, y, rgb) => {
        const i = (y * w + x) * 4;
        pixels.data[i] = rgb[0];
        pixels.data[i + 1] = rgb[1];
        pixels.data[i + 2] = rgb[2];
        pixels.data[i + 3] = 255;
    }, bucket);
    ctx.putImageData(pixels, 0, 0);
    image.__cvImmutable = true;
    releaseCanvasBackingStore(archSprite?.image);
    archBucket = bucket;
    archSprite = { image, x: arch.worldX - w / 2, y: arch.worldY - h, w, h };
    return archSprite;
}

/** Registered offshore placements (read-only): id, key, painter order, layer, world foot. */
export function offshorePlacements() {
    return PLACEMENTS;
}

/** True for a resident ground record this module produced. */
export function isOffshoreRecordId(id) {
    return typeof id === 'string' && id.startsWith(OFFSHORE_RECORD_PREFIX);
}

/** True for a resident standing (depth-sorted) record this module produced. */
export function isOffshoreStandingRecordId(id) {
    return typeof id === 'string' && id.startsWith(OFFSHORE_STANDING_PREFIX);
}

// One placed sprite: its loaded image and integer world rect, or null while
// the PNG is missing (nothing draws; no checkerboard reaches the sea).
// `winter` (the renderer's PropWinter) swaps in the snow-capped image.
function placedSprite(assets, placement, winter = null) {
    if (placement === arch) return seaArchSprite(winter?.bucket || 0);
    if (!assets?.has?.(placement.id, { request: false })) return null;
    const image = assets.get(placement.id, { request: false });
    const dims = assets.getDims?.(placement.id);
    if (!image || !dims?.w || !dims?.h) return null;
    const [ax, ay] = assets.getAnchor?.(placement.id) ?? [dims.w / 2, dims.h];
    return {
        image: winter?.image?.(placement.id) || image,
        x: placement.worldX - Math.round(ax),
        y: placement.worldY - Math.round(ay),
        w: dims.w,
        h: dims.h,
    };
}

function visibleWorldRect(ctx) {
    const m = ctx.getTransform?.();
    const width = ctx.canvas?.width || 0;
    const height = ctx.canvas?.height || 0;
    if (!m || !m.a || !m.d || !width || !height) return null;
    return {
        x0: -m.e / m.a,
        y0: -m.f / m.d,
        x1: (width - m.e) / m.a,
        y1: (height - m.f) / m.d,
    };
}

/** Canvas: the offshore sprites in painter order, world transform applied. */
export function drawOffshoreScenery(ctx, renderer) {
    const assets = renderer?.assets;
    if (!ctx || !assets) return 0;
    const view = visibleWorldRect(ctx);
    let drawn = 0;
    for (const placement of scenery) {
        // A standing rock draws in the depth pass (DrawablePass).
        if (placement.depthSorted) continue;
        const sprite = placedSprite(assets, placement, renderer.propWinter);
        if (!sprite) continue;
        if (view && (sprite.x > view.x1 || sprite.x + sprite.w < view.x0
            || sprite.y > view.y1 || sprite.y + sprite.h < view.y0)) continue;
        ctx.drawImage(sprite.image, sprite.x, sprite.y);
        drawn++;
    }
    return drawn;
}

// Resident record identity per loaded image, so a reloaded PNG (a new
// assetVersion) re-uploads under the same texture key.
const imageRevisions = new WeakMap();
let imageSerial = 0;
function imageRevision(image) {
    let revision = imageRevisions.get(image);
    if (!revision) {
        revision = `offshore:${++imageSerial}`;
        imageRevisions.set(image, revision);
    }
    return revision;
}

/**
 * Resident path: one reused `ground:offshore:*` record per loaded sprite,
 * appended to `out` in painter order. The scene builder orders every
 * `ground:*` record right after the terrain, ahead of the island's casts,
 * haze and fog; ground records never write painter depth.
 */
export function offshoreSceneryRecords(renderer, out = []) {
    const assets = renderer?.assets;
    if (!assets) return out;
    const pool = renderer._offshoreRecords || (renderer._offshoreRecords = new Map());
    for (const placement of scenery) {
        // A standing rock is a depth-sorted drawable, never a ground record:
        // drawn once, over the hull reflections, under a hull in front of it.
        if (placement.depthSorted) continue;
        const sprite = placedSprite(assets, placement, renderer.propWinter);
        if (!sprite) continue;
        let record = pool.get(placement.key);
        if (!record) {
            const materialName = placement === arch ? 'stone' : assets.getEntry?.(placement.id)?.materialClass || 'stone';
            record = {
                id: placement.recordId,
                stableKey: placement.recordId,
                textureKey: `offshore:${placement.id}`,
                sidecarKey: '',
                sx: 0,
                sy: 0,
                material: materialClassId(materialName),
                emissive: 0,
                occluder: 0,
                alpha: 1,
                writesDepth: false,
                // Between the terrain (-1) and the ground haze (-0.9).
                sequence: -0.95 + placement.order / 1000,
                sourceKind: 'individual',
            };
            pool.set(placement.key, record);
        }
        record.source = sprite.image;
        record.textureRevision = imageRevision(sprite.image);
        record.sourceWidth = sprite.w;
        record.sourceHeight = sprite.h;
        record.sw = sprite.w;
        record.sh = sprite.h;
        record.x = sprite.x;
        record.y = sprite.y;
        record.width = sprite.w;
        record.height = sprite.h;
        // Light lands at the waterline, as on a stone at its ground line.
        record.footY = placement.worldY;
        record.elevation = sprite.h > 70 ? 0.58 : 0.34;
        out.push(record);
    }
    return out;
}

/**
 * CoastBake's static reflection sources: every loaded offshore sprite, ground
 * or standing, in painter order (`{ key, id, depthSorted, textureKey, source,
 * x, y, width, height, footY }`, pooled per renderer). The layer a rock draws
 * in never changes which rocks mirror on the bake, nor the bake key.
 */
export function offshoreSceneryReflectionSources(renderer, out = []) {
    const assets = renderer?.assets;
    if (!assets) return out;
    const pool = renderer._offshoreReflectionSources || (renderer._offshoreReflectionSources = new Map());
    for (const placement of scenery) {
        const sprite = placedSprite(assets, placement, renderer.propWinter);
        if (!sprite) continue;
        let source = pool.get(placement.key);
        if (!source) {
            source = {
                key: placement.key,
                id: placement.id,
                depthSorted: placement.depthSorted,
                textureKey: `offshore:${placement.id}`,
            };
            pool.set(placement.key, source);
        }
        source.source = sprite.image;
        source.x = sprite.x;
        source.y = sprite.y;
        source.width = sprite.w;
        source.height = sprite.h;
        source.footY = placement.worldY;
        out.push(source);
    }
    return out;
}

// One opaque-texel mask per loaded image (`{ x, y, w, h, mask }` relative to
// the placed sprite, as StaticPropSprite.getAlphaMask), or null off-DOM.
const imageMasks = new WeakMap();
function imageAlphaMask(image) {
    if (!image || typeof document === 'undefined') return null;
    let mask = imageMasks.get(image);
    if (mask !== undefined) return mask;
    mask = null;
    const w = image.width;
    const h = image.height;
    if (w > 0 && h > 0) {
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        if (ctx?.getImageData) {
            ctx.drawImage(image, 0, 0);
            const data = ctx.getImageData(0, 0, w, h).data;
            const bits = new Uint8Array(w * h);
            for (let i = 0, p = 3; i < bits.length; i++, p += 4) if (data[p] > 0) bits[i] = 1;
            mask = { w, h, mask: bits };
        }
        releaseCanvasBackingStore(canvas);
    }
    imageMasks.set(image, mask);
    return mask;
}

function standingMask() {
    const base = imageAlphaMask(this.image);
    if (!base) return null;
    return { canvas: this.image, x: this.spriteX, y: this.spriteY, w: base.w, h: base.h, mask: base.mask };
}

const standingPools = new WeakMap();

/**
 * The standing offshore rocks this frame (pooled per asset store): one
 * payload per loaded depth-sorted placement, `{ id, key, propId, kind, x, y,
 * sortY, image, spriteX, spriteY, width, height, anchorX, anchorY, getMask }`.
 * `x`/`y` are the waterline foot (the painter sortY), so a hull north of the
 * foot sorts behind the rock.
 */
export function offshoreStandingProps(assets, out = [], winter = null) {
    if (!assets?.has) return out;
    let pool = standingPools.get(assets);
    if (!pool) {
        pool = new Map();
        standingPools.set(assets, pool);
    }
    for (const placement of PLACEMENTS) {
        if (!placement.depthSorted) continue;
        const sprite = placedSprite(assets, placement, winter);
        if (!sprite) continue;
        let payload = pool.get(placement.key);
        if (!payload) {
            payload = {
                id: placement.recordId,
                key: placement.key,
                propId: placement.id,
                kind: OFFSHORE_STANDING_KIND,
                order: placement.order,
                x: placement.worldX,
                y: placement.worldY,
                sortY: placement.worldY,
                materialClass: assets.getEntry?.(placement.id)?.materialClass || 'stone',
                record: null,
                getMask: standingMask,
            };
            pool.set(placement.key, payload);
        }
        payload.image = sprite.image;
        payload.spriteX = sprite.x;
        payload.spriteY = sprite.y;
        payload.width = sprite.w;
        payload.height = sprite.h;
        payload.anchorX = placement.worldX - sprite.x;
        payload.anchorY = placement.worldY - sprite.y;
        out.push(payload);
    }
    return out;
}

/** Canvas: one standing rock at its integer world rect, 1x, world transform applied. */
export function drawOffshoreStandingProp(ctx, payload) {
    if (!ctx || !payload?.image) return false;
    ctx.drawImage(payload.image, payload.spriteX, payload.spriteY);
    return true;
}

/**
 * Resident path: the standing rock's reused `offshore:standing:*` record,
 * the same texture, rect, material and light as its ground twin, but in the
 * standing band with painter depth at its waterline foot.
 */
export function offshoreStandingRecord(payload, sequence = 0) {
    if (!payload?.image) return null;
    let record = payload.record;
    if (!record) {
        record = {
            id: payload.id,
            stableKey: payload.id,
            textureKey: `offshore:${payload.propId}`,
            sidecarKey: '',
            sx: 0,
            sy: 0,
            material: materialClassId(payload.materialClass || 'stone'),
            emissive: 0,
            occluder: 0,
            alpha: 1,
            sourceKind: 'individual',
        };
        payload.record = record;
    }
    record.writesDepth = true;
    record.depthSortY = payload.sortY;
    record.sequence = sequence;
    record.source = payload.image;
    record.textureRevision = imageRevision(payload.image);
    record.sourceWidth = payload.width;
    record.sourceHeight = payload.height;
    record.sw = payload.width;
    record.sh = payload.height;
    record.x = payload.spriteX;
    record.y = payload.spriteY;
    record.width = payload.width;
    record.height = payload.height;
    // Light lands at the waterline, as on a stone at its ground line.
    record.footY = payload.y;
    record.elevation = payload.height > 70 ? 0.58 : 0.34;
    return record;
}
