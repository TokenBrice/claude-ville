// 1.3 (The Waking Isle) — emitters keep their own light, beyond the scene
// pass's own records.
//
// The resident scene pass exempts a lit authored-emitter pixel from the time
// grade (`emitterWeight` in SCENE_FRAGMENT). Two kinds of emitter never reach
// that path by themselves, and this module carries them:
//
// 1. Cache-layer props. The plaza braziers (prop.plazaBrazier) and the street and scenic
//    lanterns are baked into the terrain texture (IsometricRenderer
//    `_drawAmbientGroundProps`), which has no emissive map, so their flame
//    sidecars would never be read. `cacheEmitterRecords` adds one record per
//    such prop right after the terrain: the same atlas frame at the same
//    placement, with the world-pilot emissive page, so the flame becomes an
//    emitter and everything else draws the identical pixels it covers.
// 2. The Canvas and hybrid PostFx paths, which grade the whole finished 2D
//    frame. `drawCanvasEmitterCuts` draws one cached emitter cut per lit
//    building or emitter prop (CanvasGrade `buildEmitterCut`) on the ungraded
//    overlay, before weather and marks. A cut cannot know what the depth pass
//    later drew over it, so every villager, tree or prop in front whose drawn
//    pixels cross the cut is cut back out by its own drawn silhouette — an
//    approximation of the painter's order that errs on the graded side. On
//    the hybrid path the same carved texels' own emission is also the PostFx
//    bloom's source, as authored emission is the resident bloom's.
//
// Emitters follow the same gates as the scene pass: a building's cut takes
// its NightOccupancyGate emissive gate, every cut the source-energy envelope's
// core share. Nothing here reads mood or director state.

import { sourceEnergyFor } from './AtmosphereState.js';
import { canvasPixelCount, releaseCanvasBackingStore } from './CanvasBudget.js';
import { buildEmitterCut, CanvasOverlayStampCache, emitterNightCarry } from './CanvasGrade.js';
import { mirrorAccentGate, mirrorAccentLayers, mirrorAccentRainCut, mirrorStormDrop } from './CoastMood.js';
import {
    cacheLayerProps, emitterSourcePixels, emissiveSidecarFor, farmBridgeFlames, hasEmissiveSidecar,
    lanternGate, releaseEmitterSources, sidecarFor,
} from './EmitterSources.js';
import { DAYTIME_WORK_BLOOM_CORE, isDaytimeHighEnergyBuilding } from './gpu/GpuWorldPolicy.js';
import { roomGlintMask } from './RoomGlass.js';
import { hullGeometry } from './HarborHulls.js';

export { emissiveSidecarFor };
export { BAKED_REDRAW_SUPPORT_H, cacheEmitterRecords } from './gpu/GpuEmitterRecords.js';

// ── Canvas / hybrid PostFx ────────────────────────────────────────────────

const cuts = new Map();
let cutRevisionCounter = 0;

// Bounded tiered scratch canvas pool so small/medium emitter cuts never share
// a viewport-sized scratch canvas with full-harbor water columns or moon path
// layers, and alternating large/medium requests (e.g. 2496x1404 and 600x600)
// hit distinct buckets with zero resize thrashing while respecting both entry
// and RGBA byte budgets.
const SCRATCH_TIERS = Object.freeze([32, 64, 128, 256, 512, 768, 1024, 1536, 2048, 2560, 3072]);
const SCRATCH_BUCKET_LIMIT = 16;
const SCRATCH_MAX_BYTES = 28 * 1024 * 1024;
const SCRATCH_LARGE_STEP = 256;
const SCRATCH_OVERSIZE_SHRINK_HYSTERESIS = 120;
let scratchDocument = null;
let scratchBuckets = new Map();
let scratchBucketBytes = 0;
let scratchOversize = null;
let scratchOversizeSmallStreak = 0;
let backingOwner = null;

function ensureScratchDocument() {
    if (typeof document === 'undefined') return;
    if (scratchDocument !== document) {
        releaseScratchPool();
        scratchDocument = document;
    }
}

function releaseScratchPool() {
    for (const canvas of scratchBuckets.values()) {
        releaseCanvasBackingStore(canvas);
    }
    scratchBuckets.clear();
    scratchBucketBytes = 0;
    if (scratchOversize) {
        releaseCanvasBackingStore(scratchOversize);
        scratchOversize = null;
    }
    scratchOversizeSmallStreak = 0;
}

function nextScratchTier(n) {
    for (let i = 0; i < SCRATCH_TIERS.length; i++) {
        if (SCRATCH_TIERS[i] >= n) return SCRATCH_TIERS[i];
    }
    return 0;
}

function ceilStep(n, step) {
    return Math.max(step, Math.ceil(n / step) * step);
}

function evictOldestScratchBucket() {
    const oldest = scratchBuckets.entries().next();
    if (oldest.done) return false;
    const [oldestKey, oldestCanvas] = oldest.value;
    scratchBuckets.delete(oldestKey);
    scratchBucketBytes = Math.max(0, scratchBucketBytes - canvasPixelCount(oldestCanvas) * 4);
    releaseCanvasBackingStore(oldestCanvas);
    emitterPerfStats.scratchEvictions++;
    return true;
}

export function scratchCanvasFor(w, h) {
    ensureScratchDocument();
    const bw = nextScratchTier(w);
    const bh = nextScratchTier(h);
    const bucketBytes = bw && bh ? bw * bh * 4 : 0;
    if (bw && bh && bucketBytes <= SCRATCH_MAX_BYTES) {
        const key = (bw << 12) | bh;
        let canvas = scratchBuckets.get(key);
        if (canvas) {
            // Refresh LRU recency.
            scratchBuckets.delete(key);
            scratchBuckets.set(key, canvas);
            return canvas;
        }
        while (scratchBuckets.size >= SCRATCH_BUCKET_LIMIT
            || (scratchBuckets.size > 0 && scratchBucketBytes + bucketBytes > SCRATCH_MAX_BYTES)) {
            if (!evictOldestScratchBucket()) break;
        }
        canvas = document.createElement('canvas');
        canvas.width = bw;
        canvas.height = bh;
        scratchBuckets.set(key, canvas);
        scratchBucketBytes += bucketBytes;
        emitterPerfStats.scratchCreates++;
        return canvas;
    }
    const targetW = bw || ceilStep(w, SCRATCH_LARGE_STEP);
    const targetH = bh || ceilStep(h, SCRATCH_LARGE_STEP);
    if (!scratchOversize) {
        scratchOversize = document.createElement('canvas');
        scratchOversize.width = targetW;
        scratchOversize.height = targetH;
        scratchOversizeSmallStreak = 0;
        emitterPerfStats.scratchCreates++;
        return scratchOversize;
    }
    if (scratchOversize.width < w || scratchOversize.height < h) {
        scratchOversize.width = Math.max(scratchOversize.width, targetW);
        scratchOversize.height = Math.max(scratchOversize.height, targetH);
        scratchOversizeSmallStreak = 0;
        emitterPerfStats.scratchResizes++;
        return scratchOversize;
    }
    if (scratchOversize.width * scratchOversize.height > targetW * targetH * 2.5) {
        scratchOversizeSmallStreak++;
        if (scratchOversizeSmallStreak >= SCRATCH_OVERSIZE_SHRINK_HYSTERESIS) {
            scratchOversize.width = targetW;
            scratchOversize.height = targetH;
            scratchOversizeSmallStreak = 0;
            emitterPerfStats.scratchResizes++;
        }
    } else {
        scratchOversizeSmallStreak = 0;
    }
    return scratchOversize;
}

// NE P1.3 — quantise nightCarry to 1/16 steps so Canvas emitter cuts track
// dusk/night transitions without rebuilding every frame or growing the cache.
function nightCarryStepFor(grade) {
    return Math.round(emitterNightCarry(grade) * 16);
}

function quantisedGradeForStep(step) {
    return step > 0 ? { poolGain: 0.15 + 1.05 * (step / 16) } : null;
}

function cutFor(assets, id, grade = null, placement = null) {
    const key = placement?.textureKey || id;
    const revision = assets.assetVersion;
    const carryStep = nightCarryStepFor(grade);
    const cached = cuts.get(key);
    if (cached && cached.revision === revision && cached.assets === assets && cached.carryStep === carryStep) return cached.cut;
    const albedo = placement?.source || assets.get?.(id);
    if (!albedo) return null;
    const emissive = placement?.sidecar || sidecarFor(assets, id, 'emissive', albedo);
    if (!emissive) return null;
    const backing = cached?.backing || {};
    const cut = buildEmitterCut(albedo, emissive, quantisedGradeForStep(carryStep), backing);
    if (cut) cut._revision = ++cutRevisionCounter;
    cuts.set(key, { assets, revision, carryStep, backing, cut });
    return cut;
}

// Canvas mode loads no material companions, so an over-base part (a cycle or
// rest frame drawn over its building's own texels: the Task board lanterns)
// has no channel strip there: its emissive strip is cropped from the
// building's `.emissive.png` sidecar, fetched once beside the albedo (also
// CoastBake's 3.7 lit mirror accents, identical on both backends).
function overBaseEmissiveStrip(assets, entry, draw) {
    const overBase = draw.layer?.restIsBase === true || Boolean(draw.layer?.cycle && !draw.layer.cycle.art);
    if (!overBase) return null;
    const sidecar = emissiveSidecarFor(assets, entry.id);
    if (!sidecar) return null;
    const frames = Math.max(1, Math.round(draw.image.width / draw.frameW));
    const canvas = document.createElement('canvas');
    canvas.width = draw.frameW * frames;
    canvas.height = draw.frameH;
    const context = canvas.getContext('2d', { willReadFrequently: true });
    for (let f = 0; f < frames; f++) {
        context.drawImage(sidecar, draw.localLeft, draw.localTop, draw.frameW, draw.frameH,
            f * draw.frameW, 0, draw.frameW, draw.frameH);
    }
    return canvas;
}

// 6.1 — a manifest part's cut (the Pharos lamp and lens, portal runes, the
// Task board lanterns, every cycled emitter), from the draw's own image and
// the channel strip the GPU part record emits through, cached per strip.
export function partCutFor(assets, buildings, entry, draw, grade = null) {
    const channels = buildings.partChannelsFor?.(entry, draw);
    const key = `part|${draw.id || `${entry.id}.${draw.name}`}`;
    const revision = `${assets.assetVersion || ''}|${draw.textureRevision ?? draw.textureKey}|${channels?.key || ''}`;
    const carryStep = nightCarryStepFor(grade);
    const cached = cuts.get(key);
    if (cached?.revision === revision && cached.carryStep === carryStep) return cached.cut;
    const emissive = channels?.emissive || overBaseEmissiveStrip(assets, entry, draw);
    if (!emissive) return null;
    const backing = cached?.backing || {};
    let cut;
    try {
        cut = buildEmitterCut(draw.image, emissive, quantisedGradeForStep(carryStep), backing);
    } finally {
        if (!channels?.emissive) releaseCanvasBackingStore(emissive);
    }
    if (cut) cut._revision = ++cutRevisionCounter;
    cuts.set(key, { revision, carryStep, backing, cut });
    return cut;
}

let partScratch = null;

// Draws the lit emitter texels of the frame each part shows now, carved by
// whatever the depth pass drew in front of the building, after the
// building's own cut (a part covers the base texels under it).
function drawPartCuts(ctx, renderer, emitter, core, scale, topLeft, bottomRight, bloomOps, isDaylight = false, baseCore = core, grade = null, frameOccluders = null, viewBounds = null) {
    const buildings = renderer.buildingRenderer;
    if (!buildings?.partDrawsFor || !emitter.entry?.layers) return;
    partScratch ||= [];
    const draws = buildings.partDrawsFor(emitter.entry, emitter.building, emitter.x, emitter.y, 'whole', null, partScratch);
    for (let index = 0; index < draws.length; index++) {
        const d = draws[index];
        // VQ-8 — a part with its own gate (the banked ember floor) keeps it.
        const gate = d.emissiveGate ?? (d.fixture ? 1 : Math.max(0, emitter.gate));
        const partCore = isDaylight && d.ember ? baseCore : core;
        const alpha = Math.min(1, gate * partCore);
        if (alpha < 0.02) continue;
        const cut = partCutFor(renderer.assets, buildings, emitter.entry, d, grade);
        if (!cut) continue;
        // The frame's rect inside the strip, clipped to the cut.
        const left = Math.max(d.sx, cut.x);
        const top = Math.max(d.sy, cut.y);
        const right = Math.min(d.sx + d.sw, cut.x + cut.canvas.width);
        const bottom = Math.min(d.sy + d.sh, cut.y + cut.canvas.height);
        if (right <= left || bottom <= top) continue;
        const x = d.x + (left - d.sx);
        const y = d.y + (top - d.sy);
        const w = right - left;
        const h = bottom - top;
        const sx = left - cut.x;
        const sy = top - cut.y;
        const occluders = occludersFor(frameOccluders, emitter.sortY, emitter.sortY, x, y, w, h);
        ctx.globalAlpha = alpha;
        drawCarvedSubRect(ctx, cut.canvas, sx, sy, w, h, x, y, occluders, scale, viewBounds);
        if (bloomOps) {
            pushBloomOp(bloomOps, cut.bloom, cut._revision || 0, sx, sy, w, h, x, y, alpha, occluders);
        }
    }
}

function buildingEntriesColumnSortY(entries, worldX, fallbackSortY) {
    let best = null;
    let nearestDist = Infinity;
    for (let i = 0; i < entries.length; i++) {
        const d = entries[i];
        if (d.kind === 'building-column' && d.column) {
            if (worldX >= d.column.worldLeft && worldX <= d.column.worldRight) return d.sortY;
            const center = (d.column.worldLeft + d.column.worldRight) / 2;
            const dist = Math.abs(worldX - center);
            if (dist < nearestDist) {
                nearestDist = dist;
                best = d.sortY;
            }
        } else if (d.kind !== 'building-back') {
            best = d.sortY;
        }
    }
    return best ?? fallbackSortY;
}

function* emitterPlacements(renderer, buildingCache = null) {
    const assets = renderer.assets;
    const buildings = renderer.buildingRenderer;
    const cache = buildingCache || buildingDrawablesCacheFor(renderer);
    const buildingDrawables = cache.drawables;
    const seen = new Set();
    for (const drawable of buildingDrawables) {
        const building = drawable.building;
        if (!building || seen.has(building) || !hasEmissiveSidecar(assets, drawable.entry?.id)) continue;
        seen.add(building);
        const group = cache.byBuilding.get(building);
        const sortYAtX = (worldX) => buildingEntriesColumnSortY(group.entries, worldX, drawable.sortY);
        const frontSortY = group.frontSortY;
        const workTier = buildings._workTierFor?.(building);
        const active = buildings.partGates?.isOpen?.(`work.${building.type}`) ?? (Boolean(workTier) && workTier !== 'dormant');
        const gate = buildings._emissiveGateFor?.(building) ?? 1;
        const daytimeEmitter = isDaytimeHighEnergyBuilding(building.type, active, gate);
        yield {
            id: drawable.entry.id,
            x: drawable.wx,
            y: drawable.wy,
            sortY: sortYAtX,
            staticSortY: frontSortY,
            gate,
            daytimeEmitter,
            // 6.3 — dark rooms (and every pane by day) carved back to glass.
            glass: buildings.glassPatchFor?.(building) || null,
            entry: drawable.entry,
            building,
        };
    }
    for (const sprite of renderer.districtPropSprites || []) {
        if (!sprite?.id || !hasEmissiveSidecar(assets, sprite.id)) continue;
        // A fixture's glass (the gatehouse and sea tower lamps) says when it
        // is lit (`emitterGate`: the village's lamplight); others always are.
        const gate = typeof sprite.emitterGate === 'function' ? sprite.emitterGate() : 1;
        if (!(gate > 0)) continue;
        yield { id: sprite.id, x: sprite.x, y: sprite.y, sortY: sprite.sortY, gate };
    }
    for (const prop of cacheLayerProps()) {
        const isPlazaBrazier = prop.id === 'prop.plazaBrazier';
        const resolvedId = isPlazaBrazier ? 'prop.plazaBrazier.lit' : prop.id;
        if (!hasEmissiveSidecar(assets, resolvedId)) continue;
        // Baked into the terrain, so every villager and every static sprite
        // draws over it: static sprites carve by their own drawn silhouette
        // whatever their depth.
        const nightGated = isPlazaBrazier || prop.id === 'prop.lantern' || prop.id === 'prop.archiveCistern';
        const gate = nightGated ? lanternGate(renderer, prop) : 1;
        if (!(gate > 0)) continue;
        yield { id: resolvedId, x: prop.x, y: prop.y, sortY: -Infinity, staticSortY: -Infinity, gate };
    }
    // BR-6 — a terrain-baked bridge's flames, anchored at the span middle
    // as `_bridgeSpritePlacement` draws the sprite. Skip its own near-parapet
    // occluder prop so the parapet never self-carves the bridge's near flames.
    for (const span of renderer.bridgeSpans || []) {
        const id = renderer._bridgeSpriteId?.(span);
        if (!id || !hasEmissiveSidecar(assets, id) || renderer.bridgeLightsLit?.(span) !== true) continue;
        const x = (span.start.x + span.end.x) / 2;
        const y = (span.start.y + span.end.y) / 2;
        yield { id, x, y, sortY: -Infinity, staticSortY: -Infinity, gate: 1, skipPropPrefix: 'bridge.rail.' + span.id };
    }
    const farm = farmBridgeFlames(renderer);
    if (farm) yield { placement: farm, x: farm.x, y: farm.y, sortY: -Infinity, gate: 1 };
}

function overlaps(a, x, y, w, h) {
    return a.x < x + w && a.x + a.w > x && a.y < y + h && a.y + a.h > y;
}

// What the depth pass painted in front of `sortY` across the cut rect (world
// px), as the exact pixels the Canvas pass blitted: a villager's body cell
// (AgentSprite `currentPoseCell`, at its drawn placement) and a static
// sprite's cached drawn image. A loose rect would carve the flame away
// wherever the rect is transparent and leave the graded flame showing there
// as a grey-green ghost. The body rect stands in only where no 1:1 body cell
// was laid out this frame (the overview and crowd impostors).
export function villagerOccluder(sprite) {
    const box = sprite._bodyBox;
    const cell = typeof sprite.currentPoseCell === 'function' ? sprite.currentPoseCell() : null;
    const placeX = sprite._placeX;
    const placeY = sprite._placeY;
    // The 1:1 body lays its box inside the cell it drew this frame; an
    // impostor frame leaves the last cell elsewhere or outside the box.
    if (cell?.canvas && Number.isFinite(placeX) && Number.isFinite(placeY)
        && placeX + box.left >= cell.dx && placeX + box.right <= cell.dx + cell.sw
        && placeY + box.top >= cell.dy && placeY + box.bottom <= cell.dy + cell.sh) {
        return { x: cell.dx, y: cell.dy, w: cell.sw, h: cell.sh, image: cell.canvas, sx: cell.sx, sy: cell.sy };
    }
    return { x: sprite.x + box.left, y: sprite.y + box.top, w: box.right - box.left, h: box.bottom - box.top };
}

// Per-renderer static occluder caches, refreshed on prop/drawable/asset
// revisions while moving villagers and hulls are read live in painter order.
const staticPropCacheMap = new WeakMap();
const buildingCacheMap = new WeakMap();
const frameCacheMap = new WeakMap();
const emitterPerfStats = {
    staticPropSyncs: 0,
    staticPropRebuilds: 0,
    landmarkCacheHits: 0,
    landmarkCacheRebuilds: 0,
    carvedDraws: 0,
    uncarvedDraws: 0,
    bloomReuses: 0,
    bloomRedraws: 0,
    bloomEmptySkips: 0,
    scratchCreates: 0,
    scratchResizes: 0,
    scratchEvictions: 0,
};

function staticPropOccludersFor(renderer) {
    const props = renderer?._staticPropSprites;
    if (!props?.length) return EMPTY_ARRAY;
    emitterPerfStats.staticPropSyncs++;
    let cache = staticPropCacheMap.get(renderer);
    let needsRebuild = !cache || cache.props !== props || cache.count !== props.length;
    if (!needsRebuild) {
        const skipped = cache.skipped;
        for (let i = 0; i < skipped.length; i++) {
            const idx = skipped[i];
            const sprite = props[idx];
            if (sprite?.bounds && typeof sprite.sortY === 'number' && !Number.isNaN(sprite.sortY)) {
                needsRebuild = true;
                break;
            }
        }
    }
    if (!needsRebuild) {
        const entries = cache.entries;
        let sortChanged = false;
        for (let i = 0; i < entries.length; i++) {
            const e = entries[i];
            const sprite = props[e.index];
            const bounds = sprite?.bounds;
            if (sprite !== e.sprite || !bounds || typeof sprite.sortY !== 'number' || Number.isNaN(sprite.sortY)) {
                needsRebuild = true;
                break;
            }
            const cached = sprite._cacheCanvas;
            const cachedCanvas = cached?.canvas || null;
            const gpuRev = sprite._gpuCacheRevision || 0;
            e.id = sprite.id || null;
            if (e.sortY !== sprite.sortY) {
                e.sortY = sprite.sortY;
                sortChanged = true;
            }
            if (e.cached !== cached || e.gpuRev !== gpuRev || e.bounds !== bounds || e.image !== cachedCanvas
                || (cachedCanvas
                    ? (e.x !== cached.x || e.y !== cached.y || e.w !== cachedCanvas.width || e.h !== cachedCanvas.height)
                    : (e.x !== sprite.x + bounds.left || e.y !== sprite.y + bounds.top
                        || e.w !== bounds.right - bounds.left || e.h !== bounds.bottom - bounds.top))) {
                e.cached = cached;
                e.gpuRev = gpuRev;
                e.bounds = bounds;
                if (cachedCanvas) {
                    e.x = cached.x;
                    e.y = cached.y;
                    e.w = cachedCanvas.width;
                    e.h = cachedCanvas.height;
                    e.image = cachedCanvas;
                    e.rev = gpuRev;
                } else {
                    e.x = sprite.x + bounds.left;
                    e.y = sprite.y + bounds.top;
                    e.w = bounds.right - bounds.left;
                    e.h = bounds.bottom - bounds.top;
                    e.image = null;
                    e.rev = gpuRev;
                }
            }
        }
        if (!needsRebuild) {
            if (sortChanged) entries.sort((a, b) => b.sortY - a.sortY);
            return entries;
        }
    }
    emitterPerfStats.staticPropRebuilds++;
    const entries = [];
    const skipped = [];
    for (let i = 0; i < props.length; i++) {
        const sprite = props[i];
        const bounds = sprite?.bounds;
        if (!bounds || typeof sprite.sortY !== 'number' || Number.isNaN(sprite.sortY)) {
            skipped.push(i);
            continue;
        }
        const cached = sprite._cacheCanvas;
        const cachedCanvas = cached?.canvas || null;
        const gpuRev = sprite._gpuCacheRevision || 0;
        entries.push(cachedCanvas
            ? {
                index: i,
                sprite,
                id: sprite.id || null,
                sortY: sprite.sortY,
                cached,
                gpuRev,
                bounds,
                x: cached.x,
                y: cached.y,
                w: cachedCanvas.width,
                h: cachedCanvas.height,
                image: cachedCanvas,
                rev: gpuRev,
            }
            : {
                index: i,
                sprite,
                id: sprite.id || null,
                sortY: sprite.sortY,
                cached: null,
                gpuRev,
                bounds,
                x: sprite.x + bounds.left,
                y: sprite.y + bounds.top,
                w: bounds.right - bounds.left,
                h: bounds.bottom - bounds.top,
                image: null,
                rev: gpuRev,
            });
    }
    // Descending sortY lets occluder queries break as soon as sortY <= threshold.
    entries.sort((a, b) => b.sortY - a.sortY);
    staticPropCacheMap.set(renderer, { props, count: props.length, entries, skipped });
    return entries;
}

const EMPTY_ARRAY = Object.freeze([]);

function buildingDrawablesCacheFor(renderer) {
    const drawables = renderer?.buildingRenderer?.enumerateDrawables?.() || EMPTY_ARRAY;
    const assetVersion = renderer?.assets?.assetVersion || '';
    let cache = buildingCacheMap.get(renderer);
    if (cache && cache.drawables === drawables && cache.length === drawables.length && cache.assetVersion === assetVersion) {
        return cache;
    }
    const byBuilding = new Map();
    for (let i = 0; i < drawables.length; i++) {
        const d = drawables[i];
        if (!d?.building) continue;
        let group = byBuilding.get(d.building);
        if (!group) {
            group = { entries: [], frontSortY: d.sortY, base: null };
            byBuilding.set(d.building, group);
        }
        group.entries.push(d);
        if (d.sortY > group.frontSortY) group.frontSortY = d.sortY;
    }
    cache = {
        drawables,
        length: drawables.length,
        assetVersion,
        byBuilding,
        ready: false,
        landmarks: new OccluderGrid(),
        columns: new OccluderGrid(),
    };
    buildingCacheMap.set(renderer, cache);
    return cache;
}

// Buckets store painter-order indices, never images. An animation, a depth
// change or motion within the same cells can replace the live rectangles
// without rebuilding the grid. Queries return scratch valid until the next
// query on this grid. The bloom pass retains its own list of exact hits.
const OCCLUDER_CELL = 128;
class OccluderGrid {
    rows = new Map();
    spans = new Int32Array(0);
    entries = EMPTY_ARRAY;
    hits = [];

    sync(entries) {
        let changed = this.entries.length !== entries.length;
        this.entries = entries;
        if (this.spans.length < entries.length * 4) this.spans = new Int32Array(entries.length * 4);
        const spans = this.spans;
        for (let i = 0; i < entries.length; i++) {
            const r = entries[i];
            const left = Math.floor(r.x / OCCLUDER_CELL);
            const top = Math.floor(r.y / OCCLUDER_CELL);
            const right = Math.floor((r.x + r.w) / OCCLUDER_CELL);
            const bottom = Math.floor((r.y + r.h) / OCCLUDER_CELL);
            const k = i * 4;
            if (spans[k] === left && spans[k + 1] === top && spans[k + 2] === right && spans[k + 3] === bottom) continue;
            changed = true;
            spans[k] = left;
            spans[k + 1] = top;
            spans[k + 2] = right;
            spans[k + 3] = bottom;
        }
        if (!changed) return;
        this.rows.clear();
        for (let i = 0; i < entries.length; i++) {
            const k = i * 4;
            for (let row = spans[k + 1]; row <= spans[k + 3]; row++) {
                let cells = this.rows.get(row);
                if (!cells) this.rows.set(row, cells = new Map());
                for (let col = spans[k]; col <= spans[k + 2]; col++) {
                    let bucket = cells.get(col);
                    if (!bucket) cells.set(col, bucket = []);
                    bucket.push(i);
                }
            }
        }
    }

    query(x, y, w, h) {
        const hits = this.hits;
        hits.length = 0;
        if (!this.entries.length) return hits;
        const left = Math.floor(x / OCCLUDER_CELL);
        const top = Math.floor(y / OCCLUDER_CELL);
        const right = Math.ceil((x + w) / OCCLUDER_CELL);
        const bottom = Math.ceil((y + h) / OCCLUDER_CELL);
        for (let row = top; row < bottom; row++) {
            const cells = this.rows.get(row);
            if (!cells) continue;
            for (let col = left; col < right; col++) {
                const bucket = cells.get(col);
                if (!bucket) continue;
                for (let j = 0; j < bucket.length; j++) {
                    const i = bucket[j];
                    // Visit a multi-cell rectangle only in its first shared cell.
                    if (col !== Math.max(left, this.spans[i * 4]) || row !== Math.max(top, this.spans[i * 4 + 1])) continue;
                    if (overlaps(this.entries[i], x, y, w, h)) hits.push(i);
                }
            }
        }
        if (hits.length > 1 && (right - left > 1 || bottom - top > 1)) hits.sort((a, b) => a - b);
        return hits;
    }
}

function collectVillagerOccluders(renderer) {
    const out = [];
    const agents = renderer.agentSprites instanceof Map ? renderer.agentSprites.values() : renderer.agentSprites || [];
    for (const sprite of agents) {
        const depth = Number.isFinite(sprite?._depthSortY) ? sprite._depthSortY : sprite?.y;
        if (!sprite?._bodyBox || !Number.isFinite(sprite.x) || !Number.isFinite(depth)) continue;
        const rect = villagerOccluder(sprite);
        // The owner's depth column is sampled at the body anchor.
        rect.anchorX = sprite.x;
        rect.depth = depth;
        out.push(rect);
    }
    return out;
}

function buildFrameOccluders(renderer) {
    // DrawablePass advances this token for every depth assembly. Standalone
    // draws without an assembly must resample mutable sprites on each call.
    const token = renderer._drawableAssembly?.occlusion?.token;
    let frame = frameCacheMap.get(renderer);
    if (frame && token != null && frame.token === token) return frame;
    if (!frame) {
        frame = { villagers: new OccluderGrid(), staticProps: new OccluderGrid(), hulls: new OccluderGrid() };
        frameCacheMap.set(renderer, frame);
    }
    frame.villagers.sync(collectVillagerOccluders(renderer));
    frame.staticProps.sync(staticPropOccludersFor(renderer));
    frame.buildings = buildingDrawablesCacheFor(renderer);
    frame.buildingsReady = false;
    frame.hullsReady = false;
    frame.token = token;
    return frame;
}

function occludersFor(frame, sortY, staticSortY, x, y, w, h, skipPropId = null) {
    const out = [];
    const resolveDepth = typeof sortY === 'function' ? sortY : null;
    const { villagers, staticProps } = frame;
    const bodies = villagers.query(x, y, w, h);
    for (let i = 0; i < bodies.length; i++) {
        const v = villagers.entries[bodies[i]];
        const threshold = resolveDepth ? resolveDepth(v.anchorX) : sortY;
        if (v.depth <= threshold) continue;
        out.push(v);
    }
    const staticThreshold = typeof staticSortY === 'function' ? staticSortY(x + w / 2) : staticSortY;
    const props = staticProps.query(x, y, w, h);
    for (let i = 0; i < props.length; i++) {
        const entry = staticProps.entries[props[i]];
        if (!(entry.sortY > staticThreshold)) break;
        if (skipPropId && (entry.id === skipPropId || entry.id?.startsWith?.(skipPropId + '.'))) continue;
        out.push(entry);
    }
    return out;
}

function visibleWorldBoundsFor(ctx, pad = 1) {
    const canvas = ctx?.canvas;
    if (!canvas || !(canvas.width > 0) || !(canvas.height > 0)) return null;
    const t = ctx.getTransform?.();
    if (!t || !(t.a > 0) || !(t.d > 0) || t.b || t.c) return null;
    return {
        x0: Math.floor(-t.e / t.a) - pad,
        y0: Math.floor(-t.f / t.d) - pad,
        x1: Math.ceil((canvas.width - t.e) / t.a) + pad,
        y1: Math.ceil((canvas.height - t.f) / t.d) + pad,
    };
}

// When carving for a nearest-neighbor overlay at integer device scale where
// source and every active occluder land on whole world texels, carving at 1x
// and scaling on blit is bit-identical to carving at `scale` while touching
// `scale^2` fewer scratch pixels. Any fractional scale, fractional occluder
// placement (sub-texel moving bodies), fallback fillRect occluder, or smoothed
// target (bloom) stays on full `scale`.
function resolveCarveScale(ctx, x, y, occluders, scale) {
    if (!(scale > 1) || ctx.imageSmoothingEnabled !== false) return scale;
    if (!Number.isInteger(scale) || !Number.isInteger(x) || !Number.isInteger(y)) return scale;
    for (let i = 0; i < occluders.length; i++) {
        const rect = occluders[i];
        if (!rect.image || !Number.isInteger(rect.x) || !Number.isInteger(rect.y)) return scale;
        if (rect.sx !== undefined && (!Number.isInteger(rect.sx) || !Number.isInteger(rect.sy)
            || !Number.isInteger(rect.w) || !Number.isInteger(rect.h))) {
            return scale;
        }
    }
    return 1;
}

// The carve runs at the overlay's device scale (`scale` device px per world
// px): a body placed on a sub-texel step at zoom or DPR > 1 is cut back out
// on the device pixels it covered, so no 1-px strip of graded flame is left
// along its silhouette. Clips to the caller's source sub-rect while preserving
// sub-pixel alignment (ox, oy) on fractional scales, and clears a 2-px apron
// past (w, h) so bilinear bloom draws never sample stale texels from earlier
// draws in the same scratch bucket.
function carvedSubRect(source, sx, sy, sw, sh, x, y, occluders, scale, clipOffsetX = 0, clipOffsetY = 0) {
    const dx0 = Math.floor(clipOffsetX * scale);
    const dy0 = Math.floor(clipOffsetY * scale);
    const ox = clipOffsetX * scale - dx0;
    const oy = clipOffsetY * scale - dy0;
    const w = Math.max(1, Math.ceil(sw * scale + ox));
    const h = Math.max(1, Math.ceil(sh * scale + oy));
    const scratch = scratchCanvasFor(w + 1, h + 1);
    const ctx = scratch.getContext('2d');
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.imageSmoothingEnabled = false;
    ctx.globalCompositeOperation = 'source-over';
    ctx.clearRect(0, 0, Math.min(scratch.width, w + 2), Math.min(scratch.height, h + 2));
    ctx.setTransform(scale, 0, 0, scale, ox, oy);
    if (sx === 0 && sy === 0 && sw === source.width && sh === source.height) {
        ctx.drawImage(source, 0, 0);
    } else {
        ctx.drawImage(source, sx, sy, sw, sh, 0, 0, sw, sh);
    }
    ctx.globalCompositeOperation = 'destination-out';
    ctx.fillStyle = '#000';
    for (let i = 0; i < occluders.length; i++) {
        const rect = occluders[i];
        if (rect.sx !== undefined) {
            ctx.drawImage(rect.image, rect.sx, rect.sy, rect.w, rect.h, rect.x - x, rect.y - y, rect.w, rect.h);
        } else if (rect.image) {
            ctx.drawImage(rect.image, rect.x - x, rect.y - y);
        } else {
            ctx.fillRect(Math.floor(rect.x - x), Math.floor(rect.y - y), Math.ceil(rect.w) + 1, Math.ceil(rect.h) + 1);
        }
    }
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalCompositeOperation = 'source-over';
    return { canvas: scratch, w, h, ox, oy };
}

function drawCarvedSubRect(ctx, source, sx, sy, sw, sh, x, y, occluders, scale, viewBounds = null, fullSource = false) {
    let csx = sx;
    let csy = sy;
    let cw = sw;
    let ch = sh;
    let cx = x;
    let cy = y;
    let clipOffsetX = 0;
    let clipOffsetY = 0;
    if (viewBounds) {
        const left = Math.max(0, Math.floor(viewBounds.x0 - x));
        const top = Math.max(0, Math.floor(viewBounds.y0 - y));
        const right = Math.min(sw, Math.ceil(viewBounds.x1 - x));
        const bottom = Math.min(sh, Math.ceil(viewBounds.y1 - y));
        if (right <= left || bottom <= top) return false;
        if (left > 0 || top > 0 || right < sw || bottom < sh) {
            csx = sx + left;
            csy = sy + top;
            cw = right - left;
            ch = bottom - top;
            cx = x + left;
            cy = y + top;
            clipOffsetX = left;
            clipOffsetY = top;
        }
    }
    let activeOccluders = occluders;
    if (occluders.length && (cw !== sw || ch !== sh || cx !== x || cy !== y)) {
        const filtered = [];
        for (let i = 0; i < occluders.length; i++) {
            if (overlaps(occluders[i], cx, cy, cw, ch)) filtered.push(occluders[i]);
        }
        activeOccluders = filtered;
    }
    if (!activeOccluders.length) {
        emitterPerfStats.uncarvedDraws++;
        if (fullSource && csx === 0 && csy === 0 && cw === source.width && ch === source.height) {
            ctx.drawImage(source, cx, cy);
        } else {
            ctx.drawImage(source, csx, csy, cw, ch, cx, cy, cw, ch);
        }
        return true;
    }
    emitterPerfStats.carvedDraws++;
    const carveScale = resolveCarveScale(ctx, cx, cy, activeOccluders, scale);
    const carved = carvedSubRect(source, csx, csy, cw, ch, cx, cy, activeOccluders, carveScale, clipOffsetX, clipOffsetY);
    ctx.drawImage(carved.canvas, 0, 0, carved.w, carved.h, cx - carved.ox / carveScale, cy - carved.oy / carveScale, carved.w / carveScale, carved.h / carveScale);
    return true;
}

const bloomOps = [];
const bloomOpPool = [];
function pushBloomOp(list, source, sourceRev, sx, sy, sw, sh, x, y, alpha, occluders) {
    const idx = list.length;
    let op = bloomOpPool[idx];
    if (!op) {
        op = { source: null, sourceRev: 0, sx: 0, sy: 0, sw: 0, sh: 0, x: 0, y: 0, alpha: 1, occluders: null };
        bloomOpPool[idx] = op;
    }
    op.source = source;
    op.sourceRev = sourceRev;
    op.sx = sx;
    op.sy = sy;
    op.sw = sw;
    op.sh = sh;
    op.x = x;
    op.y = y;
    op.alpha = alpha;
    op.occluders = occluders;
    list.push(op);
}

let bloomLayer = null;
let bloomDocument = null;
let bloomRevision = 0;
let bloomPrevBounds = null;
let bloomForceFullRefresh = true;
let bloomPrevSig = [];
let bloomCurrSig = [];

function resetBloomLayer() {
    if (bloomLayer && bloomPrevBounds) {
        const bCtx = bloomLayer.getContext('2d');
        bCtx.setTransform(1, 0, 0, 1, 0, 0);
        bCtx.globalAlpha = 1;
        bCtx.globalCompositeOperation = 'source-over';
        bCtx.clearRect(
            bloomPrevBounds.x0,
            bloomPrevBounds.y0,
            bloomPrevBounds.x1 - bloomPrevBounds.x0,
            bloomPrevBounds.y1 - bloomPrevBounds.y0,
        );
        bloomPrevBounds = null;
        bloomRevision++;
    }
    bloomForceFullRefresh = true;
    bloomPrevSig.length = 0;
}

function ensureBloomCanvas(width, height) {
    if (typeof document === 'undefined') return { canvas: null, resized: false };
    let resized = false;
    if (!bloomLayer || bloomDocument !== document) {
        bloomDocument = document;
        bloomLayer = document.createElement('canvas');
        bloomLayer.width = width;
        bloomLayer.height = height;
        bloomPrevBounds = null;
        bloomForceFullRefresh = true;
        bloomPrevSig.length = 0;
        resized = true;
    } else if (bloomLayer.width !== width || bloomLayer.height !== height) {
        bloomLayer.width = width;
        bloomLayer.height = height;
        bloomPrevBounds = null;
        bloomForceFullRefresh = true;
        bloomPrevSig.length = 0;
        resized = true;
    }
    return { canvas: bloomLayer, resized };
}

function projectBoundsToBloom(bounds, x, y, w, h, ba, bb, bc, bd, be, bf, maxW, maxH) {
    const x0 = x * ba + y * bc + be;
    const y0 = x * bb + y * bd + bf;
    const x1 = (x + w) * ba + (y + h) * bc + be;
    const y1 = (x + w) * bb + (y + h) * bd + bf;
    const px0 = Math.max(0, Math.floor(Math.min(x0, x1)) - 2);
    const py0 = Math.max(0, Math.floor(Math.min(y0, y1)) - 2);
    const px1 = Math.min(maxW, Math.ceil(Math.max(x0, x1)) + 2);
    const py1 = Math.min(maxH, Math.ceil(Math.max(y0, y1)) + 2);
    if (px1 <= px0 || py1 <= py0) return bounds;
    if (!bounds) return { x0: px0, y0: py0, x1: px1, y1: py1 };
    if (px0 < bounds.x0) bounds.x0 = px0;
    if (py0 < bounds.y0) bounds.y0 = py0;
    if (px1 > bounds.x1) bounds.x1 = px1;
    if (py1 > bounds.y1) bounds.y1 = py1;
    return bounds;
}

function unionBloomRects(a, b, maxW, maxH) {
    if (!a && !b) return null;
    if (!a) return { x: b.x0, y: b.y0, w: b.x1 - b.x0, h: b.y1 - b.y0 };
    if (!b) return { x: a.x0, y: a.y0, w: a.x1 - a.x0, h: a.y1 - a.y0 };
    const x0 = Math.max(0, Math.min(a.x0, b.x0));
    const y0 = Math.max(0, Math.min(a.y0, b.y0));
    const x1 = Math.min(maxW, Math.max(a.x1, b.x1));
    const y1 = Math.min(maxH, Math.max(a.y1, b.y1));
    if (x1 <= x0 || y1 <= y0) return null;
    return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

// Phase 2 — whether a harbor hull item's lamps are hidden this frame: the
// Harbor's own per-frame verdict (`harbor._marksHidden`, cached on this
// frame's poses and occluders, so a field left from the previous frame is
// never read), else its `marksHidden` field when written (a building or an
// occluding prop covers the hull), else the raw `behindBuilding` verdict.
export function shipLampsHidden(item, harbor = null) {
    if (!item) return false;
    if (typeof harbor?._marksHidden === 'function') return harbor._marksHidden(item) === true;
    if (item.marksHidden !== undefined) return item.marksHidden === true;
    return item.behindBuilding === true;
}

function signaturesEqual(a, b) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
        if (a[i] !== b[i]) return false;
    }
    return true;
}

/**
 * Draws every lit emitter's cut on `ctx` (the world overlay) in world space.
 * Call only when the resident scene pass did not render the frame. With
 * `bloomScale` > 0 (the hybrid PostFx path) the same carved texels' own
 * emission (each cut's `bloom` half, at gate x core) is also summed onto one
 * transparent layer at `bloomScale` of the overlay's backing store and
 * returned: the hybrid bloom's source, as authored emission is the resident
 * bloom's. Returns null when nothing emits.
 */
export function drawCanvasEmitterCuts(ctx, renderer, atmosphere, bloomScale = 0) {
    const assets = renderer?.assets;
    const camera = renderer?.camera;
    if (!ctx || !assets || !camera) return null;
    backingOwner = renderer;
    const energy = sourceEnergyFor(atmosphere?.lighting);
    const core = energy.core;
    const isDaylight = energy.bucket === 'daylight';
    if (!(core > 0.02)) {
        resetBloomLayer();
        return null;
    }
    const viewport = renderer._screenViewport?.() || null;
    const topLeft = viewport ? camera.screenToWorld(0, 0) : null;
    const bottomRight = viewport ? camera.screenToWorld(viewport.width, viewport.height) : null;
    ctx.save();
    camera.applyTransform(ctx);
    ctx.imageSmoothingEnabled = false;
    ctx.globalCompositeOperation = 'source-over';
    const transform = ctx.getTransform();
    const scale = Math.max(1, Math.hypot(transform.a, transform.b));
    const viewBounds = visibleWorldBoundsFor(ctx, 1);
    const frameOccluders = buildFrameOccluders(renderer);
    const wantBloom = bloomScale > 0 && Boolean(ctx.canvas);
    bloomOps.length = 0;
    ctx.globalAlpha = 1;
    const grade = atmosphere?.lightGrade || null;
    drawMirrorAccentCuts(ctx, renderer, atmosphere, core, topLeft, bottomRight, frameOccluders, viewBounds);
    for (const emitter of emitterPlacements(renderer, frameOccluders.buildings)) {
        const emitterCore = isDaylight && emitter.daytimeEmitter ? DAYTIME_WORK_BLOOM_CORE : core;
        drawSpriteCut(ctx, renderer, emitter, emitterCore, scale, topLeft, bottomRight, wantBloom ? bloomOps : null, grade, frameOccluders, viewBounds);
        if (emitter.building) drawPartCuts(ctx, renderer, emitter, emitterCore, scale, topLeft, bottomRight, wantBloom ? bloomOps : null, isDaylight, core, grade, frameOccluders, viewBounds);
    }

    let returnedBloom = null;
    if (wantBloom) {
        const bloomWidth = Math.max(1, Math.ceil(ctx.canvas.width * bloomScale));
        const bloomHeight = Math.max(1, Math.ceil(ctx.canvas.height * bloomScale));
        const ba = transform.a * bloomScale;
        const bb = transform.b * bloomScale;
        const bc = transform.c * bloomScale;
        const bd = transform.d * bloomScale;
        const be = transform.e * bloomScale;
        const bf = transform.f * bloomScale;
        const { canvas: targetCanvas, resized } = ensureBloomCanvas(bloomWidth, bloomHeight);

        // Inspect harbor ship lamps so we know if they emit into bloomCtx and
        // whether any ship pose changed since last frame.
        const harbor = renderer.harborTraffic;
        const hasLampMethod = typeof harbor?.drawLampCuts === 'function';
        let shipLampsOpaque = false;
        let hasShipLamps = false;
        const sig = bloomCurrSig;
        sig.length = 0;
        sig.push(bloomWidth, bloomHeight, ba, bb, bc, bd, be, bf, bloomOps.length);
        for (let i = 0; i < bloomOps.length; i++) {
            const op = bloomOps[i];
            const occ = op.occluders;
            sig.push(op.source, op.sourceRev, op.sx, op.sy, op.sw, op.sh, op.x, op.y, op.alpha, occ.length);
            for (let j = 0; j < occ.length; j++) {
                const o = occ[j];
                sig.push(o.image ?? null, o.rev ?? 0, o.sx ?? -1, o.sy ?? -1, o.x, o.y, o.w, o.h);
            }
        }
        let shipBounds = null;
        if (hasLampMethod) {
            if (harbor._lampsLit === false) {
                sig.push(0);
            } else if (harbor._lampsLit === true && Array.isArray(harbor._hullItems)) {
                const items = harbor._hullItems;
                let shipCount = 0;
                const countPos = sig.length;
                sig.push(0);
                for (let i = 0; i < items.length; i++) {
                    const item = items[i];
                    const pose = item?.pose;
                    const lampAlpha = pose ? pose.alpha * core : 0;
                    // Phase 2 — the Harbor's one per-frame verdict
                    // (`marksHidden`: a building or an occluding prop covers
                    // the hull) drops its lamps; the raw depth verdict
                    // (`behindBuilding`) stands in only while no verdict was
                    // written, so a hull beside the slim Lighthouse keeps its
                    // lamps when its marks stay up. A hidden hull leaves the
                    // signature (ship count and entries), so the cache
                    // refreshes the frame its lamps hide or return.
                    if (!pose?.lamps || shipLampsHidden(item, harbor) || !(lampAlpha > 0.02)) continue;
                    shipCount++;
                    hasShipLamps = true;
                    const g = hullGeometry(pose);
                    sig.push(pose.lamps, pose.lamps.image ?? null, g.x, g.y, g.sx, g.width, g.height, Math.min(1, lampAlpha));
                    shipBounds = projectBoundsToBloom(shipBounds, g.x, g.y, g.width, g.height, ba, bb, bc, bd, be, bf, bloomWidth, bloomHeight);
                }
                sig[countPos] = shipCount;
            } else {
                shipLampsOpaque = true;
                hasShipLamps = true;
            }
        }

        if (!bloomOps.length && !hasShipLamps && !shipLampsOpaque) {
            harbor?.drawLampCuts?.(ctx, core, null);
            resetBloomLayer();
            emitterPerfStats.bloomEmptySkips++;
            returnedBloom = null;
        } else if (targetCanvas && !resized && !bloomForceFullRefresh && !shipLampsOpaque && signaturesEqual(sig, bloomPrevSig)) {
            harbor?.drawLampCuts?.(ctx, core, null);
            targetCanvas._cvEmissionMeta = {
                revision: bloomRevision,
                prevRevision: bloomRevision,
                dirtyRect: null,
                fullRefresh: false,
            };
            emitterPerfStats.bloomReuses++;
            returnedBloom = bloomPrevBounds ? targetCanvas : null;
        } else if (targetCanvas) {
            const fullRefresh = resized || bloomForceFullRefresh || !bloomPrevBounds;
            const bCtx = targetCanvas.getContext('2d');
            bCtx.setTransform(1, 0, 0, 1, 0, 0);
            bCtx.globalAlpha = 1;
            bCtx.globalCompositeOperation = 'source-over';
            if (fullRefresh) {
                bCtx.clearRect(0, 0, bloomWidth, bloomHeight);
            } else {
                bCtx.clearRect(
                    bloomPrevBounds.x0,
                    bloomPrevBounds.y0,
                    bloomPrevBounds.x1 - bloomPrevBounds.x0,
                    bloomPrevBounds.y1 - bloomPrevBounds.y0,
                );
            }
            bCtx.setTransform(ba, bb, bc, bd, be, bf);
            bCtx.imageSmoothingEnabled = true;
            bCtx.globalCompositeOperation = 'lighter';
            let currBounds = shipLampsOpaque ? { x0: 0, y0: 0, x1: bloomWidth, y1: bloomHeight } : shipBounds;
            for (let i = 0; i < bloomOps.length; i++) {
                const op = bloomOps[i];
                const projected = projectBoundsToBloom(null, op.x, op.y, op.sw, op.sh, ba, bb, bc, bd, be, bf, bloomWidth, bloomHeight);
                if (!projected) continue;
                bCtx.globalAlpha = op.alpha;
                // Do not sub-rect crop smoothed bilinear bloom emitters mid-sprite.
                const drawn = drawCarvedSubRect(
                    bCtx,
                    op.source,
                    op.sx,
                    op.sy,
                    op.sw,
                    op.sh,
                    op.x,
                    op.y,
                    op.occluders,
                    scale,
                    null,
                    op.sx === 0 && op.sy === 0 && op.sw === op.source.width && op.sh === op.source.height,
                );
                if (drawn && !shipLampsOpaque) {
                    currBounds = projectBoundsToBloom(currBounds, op.x, op.y, op.sw, op.sh, ba, bb, bc, bd, be, bf, bloomWidth, bloomHeight);
                }
            }
            harbor?.drawLampCuts?.(ctx, core, bCtx);
            const dirtyRect = fullRefresh
                ? { x: 0, y: 0, w: bloomWidth, h: bloomHeight }
                : unionBloomRects(bloomPrevBounds, currBounds, bloomWidth, bloomHeight);
            const prevRevision = bloomRevision;
            bloomRevision++;
            bloomPrevBounds = currBounds;
            // Discontinuity guard: if nothing landed in bloom, force a full
            // upload once emitters return so GPU never retains stale texels.
            bloomForceFullRefresh = !currBounds;
            // Swap signature arrays without reallocating.
            const swap = bloomPrevSig;
            bloomPrevSig = bloomCurrSig;
            bloomCurrSig = swap;
            if (shipLampsOpaque || !currBounds) bloomPrevSig.length = 0;
            targetCanvas._cvEmissionMeta = {
                revision: bloomRevision,
                prevRevision,
                dirtyRect,
                fullRefresh,
            };
            emitterPerfStats.bloomRedraws++;
            returnedBloom = currBounds ? targetCanvas : null;
        }
    } else {
        // 5.3 — lit ship lamps (masthead and stern lanterns), cut like panes.
        renderer.harborTraffic?.drawLampCuts?.(ctx, core, null);
    }

    // 2.7 — the Lighthouse lamp's own light (halo, lens flash, fans).
    ctx.globalAlpha = 1;
    renderer.buildingRenderer?.drawLanternLight?.(ctx);
    ctx.restore();
    return returnedBloom;
}

// W2 (spec 02 §4.3/§4.5/§4.7/§4.8) — Canvas fallback overlays: cached golden
// silhouette rim, Afterglow top-20 % alpenglow, and west-window apricot glint,
// drawn after the frame grade and right under `drawCanvasEmitterCuts`.
let overlayAssets = new WeakMap();
const canvasGradeOverlayCache = new CanvasOverlayStampCache();

function readImageRgba(image, width, height) {
    if (!image || !width || !height) return null;
    const scratch = document.createElement('canvas');
    scratch.width = width;
    scratch.height = height;
    const sctx = scratch.getContext('2d', { willReadFrequently: true });
    sctx.drawImage(image, 0, 0, width, height);
    const data = sctx.getImageData(0, 0, width, height).data;
    scratch.width = 0;
    scratch.height = 0;
    return data;
}

function gradeOverlayDescriptorFor(assets, id, entry, gate, glass, panes) {
    let cache = overlayAssets.get(assets);
    if (!cache || cache.version !== assets.assetVersion) {
        cache = { version: assets.assetVersion, descriptors: new Map() };
        overlayAssets.set(assets, cache);
    }
    const albedoImg = assets.get?.(id);
    const width = albedoImg?.naturalWidth || albedoImg?.width || 0;
    const height = albedoImg?.naturalHeight || albedoImg?.height || 0;
    if (!width || !height) return null;
    const alpenglowRow = Number(entry?.alpenglowRow) || 0;
    const surfaceCoded = entry?.surfaceCode === true;
    const occluderImg = surfaceCoded ? sidecarFor(assets, id, 'occluder') : null;
    const emissiveImg = surfaceCoded && entry?.emissiveSidecar === true ? emissiveSidecarFor(assets, id) : null;
    if (!alpenglowRow && !occluderImg) return null;
    const key = `${assets.assetVersion || ''}|${id}`;
    let entryState = cache.descriptors.get(key);
    if (!entryState || entryState.albedoImg !== albedoImg || entryState.occluderImg !== occluderImg || entryState.emissiveImg !== emissiveImg) {
        const albedo = readImageRgba(albedoImg, width, height);
        const geometry = occluderImg ? readImageRgba(occluderImg, width, height) : null;
        const emissiveRgba = emissiveImg ? readImageRgba(emissiveImg, width, height) : null;
        entryState = {
            albedoImg,
            occluderImg,
            emissiveImg,
            emissiveRgba,
            unlitKey: '',
            descriptor: {
                width,
                height,
                albedo,
                geometry,
                alpenglowRow,
                unlitEmitter: null,
                revision: 1,
            },
        };
        cache.descriptors.set(key, entryState);
    }
    const gx0 = Math.round(glass?.left ?? glass?.x ?? 0);
    const gy0 = Math.round(glass?.top ?? glass?.y ?? 0);
    const unlitKey = `${gate === 0}|${gx0},${gy0}`;
    if ((panes || entryState.emissiveRgba) && (entryState.unlitKey !== unlitKey || entryState.panes !== panes)) {
        entryState.unlitKey = unlitKey;
        entryState.panes = panes;
        const mask = new Uint8Array(width * height);
        if (panes) {
            const { w, h } = panes.map;
            for (let y = 0; y < h; y++) {
                const sy = gy0 + y;
                if (sy < 0 || sy >= height) continue;
                const start = Math.max(0, -gx0);
                const end = Math.min(w, width - gx0);
                if (start < end) mask.set(panes.data.subarray(y * w + start, y * w + end), sy * width + gx0 + start);
            }
        } else if (gate === 0 && !glass && entryState.emissiveRgba) {
            for (let p = 0; p < mask.length; p++) mask[p] = entryState.emissiveRgba[p * 4 + 3];
        }
        entryState.descriptor.unlitEmitter = mask;
        entryState.descriptor.revision += 1;
    }
    return entryState.descriptor;
}

export function drawCanvasGradeOverlays(ctx, renderer, atmosphere) {
    const assets = renderer?.assets;
    const camera = renderer?.camera;
    const grade = atmosphere?.lightGrade || null;
    if (!ctx || !assets || !camera || !grade) return;
    if (!(grade.rimStrength > 0) && !(grade.afterglow > 0) && !(grade.windowGlint > 0)) return;
    const viewport = renderer._screenViewport?.() || null;
    const topLeft = viewport ? camera.screenToWorld(0, 0) : null;
    const bottomRight = viewport ? camera.screenToWorld(viewport.width, viewport.height) : null;
    ctx.save();
    camera.applyTransform(ctx);
    ctx.imageSmoothingEnabled = false;
    ctx.globalCompositeOperation = 'source-over';
    ctx.globalAlpha = 1;
    const transform = ctx.getTransform();
    const scale = Math.max(1, Math.hypot(transform.a, transform.b));
    const buildings = renderer.buildingRenderer;
    const frameOccluders = buildFrameOccluders(renderer);
    const buildingDrawables = frameOccluders.buildings.drawables;
    const seen = new Set();
    for (const drawable of buildingDrawables) {
        const building = drawable.building;
        const id = drawable.entry?.id;
        if (!building || !id || seen.has(building)) continue;
        seen.add(building);
        const entry = assets.getEntry?.(id) || drawable.entry;
        if (!entry?.surfaceCode && !(Number(entry?.alpenglowRow) > 0)) continue;
        const gate = buildings._emissiveGateFor?.(building) ?? 1;
        const glass = buildings.glassPatchFor?.(building) || null;
        const panes = grade.windowGlint > 0 ? roomGlintMask(buildings, building.type, glass) : null;
        const desc = gradeOverlayDescriptorFor(assets, id, entry, gate, glass, panes);
        if (!desc) continue;
        const stamp = canvasGradeOverlayCache.get(desc, grade);
        if (!stamp) continue;
        const [ax, ay] = assets.getAnchor(id);
        const x = Math.round(drawable.wx - ax);
        const y = Math.round(drawable.wy - ay);
        if (topLeft && (x > bottomRight.x || y > bottomRight.y || x + stamp.width < topLeft.x || y + stamp.height < topLeft.y)) continue;
        const group = frameOccluders.buildings.byBuilding.get(building);
        const sortYAtX = (worldX) => buildingEntriesColumnSortY(group.entries, worldX, drawable.sortY);
        drawCarvedBuildingLayer(ctx, renderer, { canvas: stamp, x, y }, building, sortYAtX, frameOccluders);
    }
    if (grade.afterglow > 0) {
        const viewBounds = visibleWorldBoundsFor(ctx, 1);
        for (const sprite of renderer.districtPropSprites || []) {
            const id = sprite?.id;
            const entry = id ? assets.getEntry?.(id) : null;
            if (!entry || !(Number(entry.alpenglowRow) > 0)) continue;
            const desc = gradeOverlayDescriptorFor(assets, id, entry, 0, null);
            if (!desc) continue;
            const stamp = canvasGradeOverlayCache.get(desc, grade);
            if (!stamp) continue;
            const [ax, ay] = assets.getAnchor(id);
            const x = Math.round(sprite.x - ax);
            const y = Math.round(sprite.y - ay);
            if (topLeft && (x > bottomRight.x || y > bottomRight.y || x + stamp.width < topLeft.x || y + stamp.height < topLeft.y)) continue;
            const occluders = occludersFor(frameOccluders, sprite.sortY, sprite.sortY, x, y, stamp.width, stamp.height, id);
            drawCarvedSubRect(ctx, stamp, 0, 0, stamp.width, stamp.height, x, y, occluders, scale, viewBounds, true);
        }
    }
    ctx.restore();
}

// 3.7 — the Canvas twin of the lit mirror accent records: each lit glass
// group's accents at its gate, under every building cut. The gate is an
// ordered 4x4 Bayer share of the accent texels the rain left (world-locked,
// `mirrorAccentRainCut`: EN-7, a fading room thins the survivors), never a
// partial alpha: a half-alpha amber over the graded teal water mixes to
// lime, so every drawn accent texel stays its own palette colour.
function drawMirrorAccentCuts(ctx, renderer, atmosphere, core, topLeft, bottomRight, frameOccluders = null, viewBounds = null) {
    // EN-7 — the frame's one mirror break (the mood layer's too).
    const drop = mirrorStormDrop(atmosphere?.weather, atmosphere);
    for (const whole of mirrorAccentLayers(renderer)) {
        const share = Math.min(1, mirrorAccentGate(renderer, whole, atmosphere) * core);
        if (share < 0.02) continue;
        const { x, y, w, h } = whole;
        if (topLeft && (x > bottomRight.x || y > bottomRight.y || x + w < topLeft.x || y + h < topLeft.y)) continue;
        const gated = mirrorAccentRainCut(whole, drop, share);
        if (gated) drawCarvedTerrainLayer(ctx, renderer, { canvas: gated.canvas, x, y, w, h }, frameOccluders, viewBounds);
    }
}

// Every harbour hull the Canvas depth pass drew this frame, as its drawn
// frame (HarborHulls `drawHullFallback`): hulls float on the water, so each
// covers whatever lies on the water under it.
function hullOccluders(renderer) {
    const out = [];
    for (const drawable of renderer._drawables || []) {
        const pose = drawable?.payload?.pose;
        if (!pose?.strip?.image) continue;
        const g = hullGeometry(pose);
        const rect = { x: g.x, y: g.y, w: g.width, h: g.height, image: pose.strip.image, sx: g.sx, sy: 0 };
        out.push(rect);
    }
    return out;
}

function alphaBoundsFromRgba(data, width, height) {
    let x0 = width;
    let y0 = height;
    let x1 = -1;
    let y1 = -1;
    for (let y = 0; y < height; y++) {
        const row = y * width * 4;
        for (let x = 0; x < width; x++) {
            if (data[row + x * 4 + 3] === 0) continue;
            if (x < x0) x0 = x;
            if (y < y0) y0 = y;
            if (x > x1) x1 = x;
            if (y > y1) y1 = y;
        }
    }
    if (x1 < 0) return null;
    return { sx: x0, sy: y0, sw: x1 - x0 + 1, sh: y1 - y0 + 1 };
}

function layerSubRect(layer, viewBounds) {
    const canvas = layer.canvas;
    const fullW = canvas.width;
    const fullH = canvas.height;
    let sx = 0;
    let sy = 0;
    let sw = fullW;
    let sh = fullH;
    const cb = layer.contentBounds;
    if (cb) {
        if (cb.sw <= 0 || cb.sh <= 0) return null;
        sx = cb.sx;
        sy = cb.sy;
        sw = cb.sw;
        sh = cb.sh;
    } else if (layer.sw !== undefined && layer.sh !== undefined) {
        sx = layer.sx || 0;
        sy = layer.sy || 0;
        sw = layer.sw;
        sh = layer.sh;
    }
    let x = layer.x + sx;
    let y = layer.y + sy;
    let clipOffsetX = 0;
    let clipOffsetY = 0;
    if (viewBounds) {
        const left = Math.max(0, Math.floor(viewBounds.x0 - x));
        const top = Math.max(0, Math.floor(viewBounds.y0 - y));
        const right = Math.min(sw, Math.ceil(viewBounds.x1 - x));
        const bottom = Math.min(sh, Math.ceil(viewBounds.y1 - y));
        if (right <= left || bottom <= top) return null;
        if (left > 0 || top > 0 || right < sw || bottom < sh) {
            sx += left;
            sy += top;
            sw = right - left;
            sh = bottom - top;
            x += left;
            y += top;
            clipOffsetX = left;
            clipOffsetY = top;
        }
    }
    return {
        sx,
        sy,
        sw,
        sh,
        x,
        y,
        clipOffsetX,
        clipOffsetY,
        fullSource: sx === 0 && sy === 0 && sw === fullW && sh === fullH,
    };
}

/**
 * Draws a world-space layer that lies on the terrain (`{ canvas, x, y }`,
 * world px) on the ungraded overlay `ctx` (camera transform applied), carved
 * by every villager, static sprite, landmark and harbour hull the depth pass
 * drew over it, by their own drawn pixels. Used by the 3.7 mirror accents
 * and the 2.9 water columns (CanvasWaterState `drawCanvasWaterColumns`).
 */
export function drawCarvedTerrainLayer(ctx, renderer, layer, frameOccluders = null, viewBounds = null) {
    if (renderer) backingOwner = renderer;
    const transform = ctx.getTransform();
    const scale = Math.max(1, Math.hypot(transform.a, transform.b));
    const bounds = viewBounds ?? visibleWorldBoundsFor(ctx, 1);
    const sub = layerSubRect(layer, bounds);
    if (!sub) return;
    const frame = frameOccluders || buildFrameOccluders(renderer);
    const occluders = occludersFor(frame, -Infinity, -Infinity, sub.x, sub.y, sub.sw, sub.sh);
    syncBuildingOccluders(renderer, frame);
    if (!frame.hullsReady) {
        frame.hulls.sync(hullOccluders(renderer));
        frame.hullsReady = true;
    }
    for (const grid of [frame.buildings.landmarks, frame.hulls]) {
        const hits = grid.query(sub.x, sub.y, sub.sw, sub.sh);
        for (let i = 0; i < hits.length; i++) occluders.push(grid.entries[hits[i]]);
    }
    if (!occluders.length) {
        emitterPerfStats.uncarvedDraws++;
        if (sub.fullSource) ctx.drawImage(layer.canvas, sub.x, sub.y);
        else ctx.drawImage(layer.canvas, sub.sx, sub.sy, sub.sw, sub.sh, sub.x, sub.y, sub.sw, sub.sh);
        return;
    }
    emitterPerfStats.carvedDraws++;
    const carveScale = resolveCarveScale(ctx, sub.x, sub.y, occluders, scale);
    const carved = carvedSubRect(
        layer.canvas,
        sub.sx,
        sub.sy,
        sub.sw,
        sub.sh,
        sub.x,
        sub.y,
        occluders,
        carveScale,
        sub.clipOffsetX,
        sub.clipOffsetY,
    );
    ctx.drawImage(carved.canvas, 0, 0, carved.w, carved.h, sub.x - carved.ox / carveScale, sub.y - carved.oy / carveScale, carved.w / carveScale, carved.h / carveScale);
}

// Static rock crystals only: existing authored cool emission, not reserve,
// cargo or assay art. Restore their own cyan/mint palette faintly after C2.
export function drawMineCrystalGlow(ctx, renderer) {
    if (renderer.villageLampsLit?.() !== true) return;
    const buildings = renderer.buildingRenderer;
    const cache = buildingDrawablesCacheFor(renderer);
    const buildingDrawables = cache.drawables;
    const drawable = buildingDrawables.find(d => d.building?.type === 'mine');
    if (!drawable) return;
    const assets = renderer.assets;
    const id = 'building.mine';
    const image = assets.get(id);
    const mask = emissiveSidecarFor(assets, id);
    if (!image || !mask) return;
    const version = assets.assetVersion || '';
    let cut = buildings._mineCrystalCut;
    if (!cut || cut.image !== image || cut.mask !== mask || cut.version !== version) {
        releaseCanvasBackingStore(cut?.canvas);
        releaseCanvasBackingStore(cut?.halo);
        const w = image.naturalWidth || image.width;
        const h = image.naturalHeight || image.height;
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        const c = canvas.getContext('2d', { willReadFrequently: true });
        c.drawImage(mask, 0, 0, w, h);
        const emission = c.getImageData(0, 0, w, h).data;
        c.clearRect(0, 0, w, h);
        c.drawImage(image, 0, 0);
        const art = c.getImageData(0, 0, w, h);
        for (let i = 0; i < art.data.length; i += 4) {
            // Warm cave/lantern texels remain occupancy-gated; slate rock is
            // not emissive. Only sidecar-authored cyan/mint survives.
            if (!emission[i + 3] || emission[i + 1] < emission[i] * 1.15 || emission[i + 2] < emission[i] * 1.15) art.data[i + 3] = 0;
        }
        c.putImageData(art, 0, 0);
        const canvasBounds = alphaBoundsFromRgba(art.data, w, h);
        // Two small cyan dilation courses outside the authored crystal
        // texels, checker-dithered at the rim. No radial blur, no data art:
        // the mask only lives high on the static rock, above the carts and
        // reserve. Warm cave/lantern emission is explicitly excluded.
        const haloArt = c.getImageData(0, 0, w, h);
        haloArt.data.fill(0);
        for (let y = 0; y < h; y++) {
            for (let x = 0; x < w; x++) {
                const index = (y * w + x) * 4;
                if (emission[index + 3]) continue;
                let distance = 5;
                for (let dy = -4; dy <= 4; dy++) {
                    const row = y + dy;
                    if (row < 0 || row >= h) continue;
                    for (let dx = -4; dx <= 4; dx++) {
                        const column = x + dx;
                        const d = Math.abs(dx) + Math.abs(dy);
                        if (column < 0 || column >= w || d >= distance) continue;
                        if (art.data[(row * w + column) * 4 + 3]) distance = d;
                    }
                }
                if (distance > 4 || (distance > 2 && ((x + y) & 1))) continue;
                haloArt.data[index] = 103;
                haloArt.data[index + 1] = 190;
                haloArt.data[index + 2] = 191;
                haloArt.data[index + 3] = distance <= 2 ? 76 : 32;
            }
        }
        const halo = document.createElement('canvas');
        halo.width = w;
        halo.height = h;
        halo.getContext('2d').putImageData(haloArt, 0, 0);
        const haloBounds = alphaBoundsFromRgba(haloArt.data, w, h);
        cut = buildings._mineCrystalCut = { image, mask, version, canvas, halo, canvasBounds, haloBounds };
    }
    const [ax, ay] = assets.getAnchor(id);
    const group = cache.byBuilding.get(drawable.building);
    const mineDepth = (worldX) => buildingEntriesColumnSortY(group.entries, worldX, drawable.sortY);
    const frame = buildFrameOccluders(renderer);
    const baseX = Math.round(drawable.wx - ax);
    const baseY = Math.round(drawable.wy - ay);
    ctx.save();
    ctx.globalAlpha = 0.65;
    if (cut.haloBounds) {
        drawCarvedBuildingLayer(ctx, renderer, {
            canvas: cut.halo, x: baseX, y: baseY, contentBounds: cut.haloBounds,
        }, drawable.building, mineDepth, frame);
    }
    if (cut.canvasBounds) {
        drawCarvedBuildingLayer(ctx, renderer, {
            canvas: cut.canvas, x: baseX, y: baseY, contentBounds: cut.canvasBounds,
        }, drawable.building, mineDepth, frame);
    }
    ctx.restore();
}

/**
 * A building-local emitter layer, carved at its owner's painter depth on
 * every backend. Unlike terrain light, the owner's own rock must not erase
 * the cut; later landmarks, props and body silhouettes still cover it.
 */
export function drawCarvedBuildingLayer(ctx, renderer, layer, owner, sortY, frameOccluders = null) {
    if (renderer) backingOwner = renderer;
    const transform = ctx.getTransform();
    const scale = Math.max(1, Math.hypot(transform.a, transform.b));
    const viewBounds = visibleWorldBoundsFor(ctx, 1);
    const sub = layerSubRect(layer, viewBounds);
    if (!sub) return;
    // Evaluate column sortY at the uncropped layer center so contentBounds or
    // viewport clipping never shifts the static-prop depth threshold.
    const staticSortY = typeof sortY === 'function'
        ? sortY(layer.x + layer.canvas.width / 2)
        : sortY;
    const frame = frameOccluders || buildFrameOccluders(renderer);
    const occluders = occludersFor(frame, sortY, staticSortY, sub.x, sub.y, sub.sw, sub.sh);
    syncBuildingOccluders(renderer, frame);
    const grid = frame.buildings.columns;
    const hits = grid.query(sub.x, sub.y, sub.sw, sub.sh);
    for (let i = 0; i < hits.length; i++) {
        const rect = grid.entries[hits[i]];
        const drawable = rect.drawable;
        if (drawable.building === owner) continue;
        const threshold = typeof sortY === 'function'
            ? sortY(drawable.column ? (drawable.column.worldLeft + drawable.column.worldRight) / 2 : drawable.wx)
            : sortY;
        if (drawable.sortY > threshold) occluders.push(rect);
    }
    if (!occluders.length) {
        emitterPerfStats.uncarvedDraws++;
        if (sub.fullSource) ctx.drawImage(layer.canvas, sub.x, sub.y);
        else ctx.drawImage(layer.canvas, sub.sx, sub.sy, sub.sw, sub.sh, sub.x, sub.y, sub.sw, sub.sh);
        return;
    }
    emitterPerfStats.carvedDraws++;
    const carveScale = resolveCarveScale(ctx, sub.x, sub.y, occluders, scale);
    const carved = carvedSubRect(
        layer.canvas,
        sub.sx,
        sub.sy,
        sub.sw,
        sub.sh,
        sub.x,
        sub.y,
        occluders,
        carveScale,
        sub.clipOffsetX,
        sub.clipOffsetY,
    );
    ctx.drawImage(carved.canvas, 0, 0, carved.w, carved.h, sub.x - carved.ox / carveScale, sub.y - carved.oy / carveScale, carved.w / carveScale, carved.h / carveScale);
}

// Terrain sees a whole landmark once. A building-local cut sees individual
// columns in drawable order. Both indices follow the drawable cache and must
// also notice late image loads or replacements at the same asset version.
function syncBuildingOccluders(renderer, frame) {
    if (frame.buildingsReady) return;
    const cache = frame.buildings;
    const assets = renderer.assets;
    let changed = !cache.ready;
    for (const group of cache.byBuilding.values()) {
        const d = group.entries[0];
        const id = d.entry?.id;
        const image = id && assets.get?.(id);
        const anchor = image && assets.getAnchor?.(id);
        if (!anchor) {
            if (group.base) changed = true;
            group.base = null;
            continue;
        }
        const x = Math.round(d.wx - anchor[0]);
        const y = Math.round(d.wy - anchor[1]);
        const w = image.naturalWidth || image.width;
        const h = image.naturalHeight || image.height;
        const prev = group.base;
        if (prev && prev.image === image && prev.x === x && prev.y === y && prev.w === w && prev.h === h) continue;
        group.base = { x, y, w, h, image };
        changed = true;
    }
    if (changed) {
        const landmarks = [];
        const columns = [];
        for (const d of cache.drawables) {
            const group = cache.byBuilding.get(d.building);
            const base = group?.base;
            if (!base) continue;
            if (group.entries[0] === d) landmarks.push(base);
            const column = d.kind === 'building-column' && d.column;
            columns.push(column
                ? { drawable: d, x: base.x + column.sx, y: base.y, w: column.sw, h: base.h, image: base.image, sx: column.sx, sy: 0 }
                : { drawable: d, ...base });
        }
        cache.landmarks.sync(landmarks);
        cache.columns.sync(columns);
        cache.ready = true;
        emitterPerfStats.landmarkCacheRebuilds++;
    } else {
        emitterPerfStats.landmarkCacheHits++;
    }
    frame.buildingsReady = true;
}

function drawSpriteCut(ctx, renderer, emitter, core, scale, topLeft, bottomRight, bloomOpsList, grade = null, frameOccluders = null, viewBounds = null) {
    const assets = renderer.assets;
    const alpha = Math.min(1, Math.max(0, emitter.gate) * core);
    if (alpha < 0.02) return;
    const cut = cutFor(assets, emitter.id, grade, emitter.placement);
    if (!cut) return;
    const [ax, ay] = emitter.placement ? [0, 0] : assets.getAnchor(emitter.id);
    const x = Math.round(emitter.x - ax) + cut.x;
    const y = Math.round(emitter.y - ay) + cut.y;
    const { width, height } = cut.canvas;
    if (topLeft && (x > bottomRight.x || y > bottomRight.y || x + width < topLeft.x || y + height < topLeft.y)) return;
    const occluders = occludersFor(frameOccluders, emitter.sortY, emitter.staticSortY ?? emitter.sortY, x, y, width, height, emitter.skipPropPrefix || null);
    if (emitter.glass) {
        const glass = emitter.glass;
        const gw = glass.w ?? glass.canvas?.width ?? 0;
        const gh = glass.h ?? glass.canvas?.height ?? 0;
        occluders.push({ x: x - cut.x + glass.left, y: y - cut.y + glass.top, w: gw, h: gh, image: glass.canvas, rev: glass.revision ?? 0 });
    }
    ctx.globalAlpha = alpha;
    drawCarvedSubRect(ctx, cut.canvas, 0, 0, width, height, x, y, occluders, scale, viewBounds, true);
    if (bloomOpsList) {
        pushBloomOp(bloomOpsList, cut.bloom, cut._revision || 0, 0, 0, width, height, x, y, alpha, occluders);
    }
}

function* cutCanvases() {
    for (const { backing } of cuts.values()) {
        yield backing.canvas;
        yield backing.bloom;
    }
}

// Scratch includes derived cuts, masks and decoded sidecars.
export function emitterCutsVolatilePixels(renderer = null) {
    if (renderer && backingOwner && backingOwner !== renderer) {
        return { scratch: 0, bloom: 0, total: 0 };
    }
    let scratch = Math.round(scratchBucketBytes / 4) + canvasPixelCount(scratchOversize);
    for (const canvas of cutCanvases()) scratch += canvasPixelCount(canvas);
    scratch += emitterSourcePixels();
    const bloom = canvasPixelCount(bloomLayer);
    return {
        scratch,
        bloom,
        total: scratch + bloom,
    };
}

/**
 * Releases persistent carve scratch canvases and the cached hybrid bloom
 * backing store (for Dashboard suspend, renderer dispose, or WebGL context
 * restore). Subsequent draws allocate fresh backing stores and emit a full
 * bloom refresh.
 */
export function releaseEmitterCutsBacking(renderer = null) {
    if (renderer) {
        staticPropCacheMap.delete(renderer);
        buildingCacheMap.delete(renderer);
        frameCacheMap.delete(renderer);
        if (backingOwner && backingOwner !== renderer) return;
    }
    releaseScratchPool();
    for (const canvas of cutCanvases()) releaseCanvasBackingStore(canvas);
    cuts.clear();
    releaseEmitterSources();
    overlayAssets = new WeakMap();
    partScratch = null;
    if (bloomLayer) {
        releaseCanvasBackingStore(bloomLayer);
        bloomLayer = null;
    }
    bloomDocument = null;
    bloomPrevBounds = null;
    bloomForceFullRefresh = true;
    bloomPrevSig.length = 0;
    bloomCurrSig.length = 0;
    bloomOps.length = 0;
    for (let i = 0; i < bloomOpPool.length; i++) {
        const op = bloomOpPool[i];
        op.source = null;
        op.occluders = null;
    }
    backingOwner = null;
    bloomRevision++;
}

export function emitterCutsDiagnostics() {
    const buckets = [];
    for (const [key, canvas] of scratchBuckets) {
        buckets.push({ w: canvas.width, h: canvas.height, key });
    }
    return {
        ...emitterPerfStats,
        buckets,
        scratchBucketBytes,
        scratchMaxBytes: SCRATCH_MAX_BYTES,
        oversizeScratch: scratchOversize ? { w: scratchOversize.width, h: scratchOversize.height } : null,
        bloomRevision,
        bloomBounds: bloomPrevBounds ? {
            x: bloomPrevBounds.x0,
            y: bloomPrevBounds.y0,
            w: bloomPrevBounds.x1 - bloomPrevBounds.x0,
            h: bloomPrevBounds.y1 - bloomPrevBounds.y0,
        } : null,
    };
}
