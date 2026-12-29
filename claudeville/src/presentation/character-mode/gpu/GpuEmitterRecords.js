// Resident scene records for baked emitters, mirror accents and water masks.
import { atlasSourceRect } from '../AssetManager.js';
import { mirrorAccentGate, mirrorAccentLayers, mirrorAccentRainCut, mirrorStormDrop } from '../CoastMood.js';
import {
    cacheLayerProps, farmBridgeFlames, hasEmissiveSidecar, lanternGate, maskedSource, waterMaterialMap,
} from '../EmitterSources.js';
import { materialClassId } from './GpuWorldPolicy.js';

// A record that redraws the terrain's own baked texels must cover them, but its
// foot (`footY`) puts it in the depth test, where the corner of a terrace
// behind the art cut a plaza brazier's base in two. This support height (world
// px, read by the depth alone) stands it in front of every terrace.
export const BAKED_REDRAW_SUPPORT_H = 4096;

/**
 * GPU records for the terrain-baked emitter props. Plain records (the policy
 * normalizer fills the V9 fields): no painter depth, sequence between the
 * terrain and the drawables. Atlas-backed props use already resident pages.
 * `channelRevision(assets, atlasId)` is GpuSceneBuilder's atlas channel
 * revision, so these records share the landmark batches' channel textures.
 */
export function cacheEmitterRecords(renderer, channelRevision) {
    const assets = renderer?.assets;
    if (!assets) return [];
    // While the lamps burn, a lamp post or brazier takes light as a standing
    // prop at its own foot, not as the flat paving it is baked into (which
    // bleached it to the pool's cream). By day it stays part of the terrain.
    const standing = renderer.villageLampsLit?.() === true;
    const records = cacheWaterRecords(renderer);
    mirrorAccentRecords(renderer, records);
    bridgeEmitterRecords(renderer, records);
    for (const prop of cacheLayerProps()) {
        // W1-C 1.3 — plaza braziers bake cold charcoal/ash by day and swap to
        // the lit flame sheet (`prop.plazaBrazier.lit`) only once the
        // Lamplighter's Round reaches them at night.
        const isPlazaBrazier = prop.id === 'prop.plazaBrazier';
        const resolvedId = isPlazaBrazier ? 'prop.plazaBrazier.lit' : prop.id;
        if (!hasEmissiveSidecar(assets, resolvedId)) continue;
        const nightGated = isPlazaBrazier || prop.id === 'prop.lantern' || prop.id === 'prop.archiveCistern';
        const gate = nightGated ? lanternGate(renderer, prop) : 1;
        if (isPlazaBrazier && !(gate > 0)) continue;
        const frame = assets.getAtlasFrame?.(resolvedId);
        const atlasId = frame?.atlas;
        if (atlasId) {
            if (!renderer._gpuAtlasResident) continue;
            const albedo = assets.getAtlas?.(atlasId, 'albedo') || null;
            const emissive = assets.getAtlas?.(atlasId, 'emissive') || null;
            if (!albedo || !emissive || !frame?.rect) continue;
            const { sx, sy, sw, sh } = atlasSourceRect(frame.rect);
            const [ax, ay] = assets.getAnchor(resolvedId);
            const key = `cache-emitter:${resolvedId}:${prop.tileX},${prop.tileY}`;
            records.push({
                id: key,
                stableKey: key,
                textureKey: atlasId,
                sidecarKey: `${atlasId}:channels`,
                source: albedo,
                materialSource: assets.getAtlas?.(atlasId, 'material') || null,
                emissiveSource: emissive,
                sourceWidth: albedo.width,
                sourceHeight: albedo.height,
                sx,
                sy,
                sw,
                sh,
                x: Math.round(prop.x - ax),
                y: Math.round(prop.y - ay),
                width: sw,
                height: sh,
                material: materialClassId(assets.getMaterialMetadata?.(resolvedId)?.materialClass || 'default'),
                elevation: 0.34,
                emissive: 0,
                emissiveGate: gate,
                occluder: 0,
                footY: standing ? Math.round(prop.y) : undefined,
                supportH: standing ? BAKED_REDRAW_SUPPORT_H : 0,
                textureRevision: assets.assetVersion || 0,
                sidecarRevision: channelRevision(assets, atlasId),
                sequence: -0.5,
                sourceKind: 'atlas',
            });
            continue;
        }
        // Individual cache emissive props (e.g., prop.archiveCistern's cool
        // night-only rune rim): redraw only their emissive texels when lit.
        if (!(gate > 0) || typeof document === 'undefined') continue;
        const sidecar = assets.getCompanion?.(resolvedId, 'emissive') || null;
        const albedo = renderer.propWinter?.image?.(resolvedId) || assets.get?.(resolvedId) || null;
        if (!sidecar || !albedo?.width) continue;
        const [ax, ay] = assets.getAnchor(resolvedId);
        const key = `cache-emitter:${resolvedId}:${prop.tileX},${prop.tileY}`;
        const textureKey = `${key}:${assets.assetVersion || 0}`;
        records.push({
            id: key,
            stableKey: key,
            textureKey,
            sidecarKey: `${textureKey}:channels`,
            source: maskedSource(albedo, sidecar, key, textureKey),
            materialSource: assets.getCompanion?.(resolvedId, 'material') || null,
            emissiveSource: sidecar,
            occluderSource: null,
            sourceWidth: albedo.width,
            sourceHeight: albedo.height,
            sx: 0,
            sy: 0,
            sw: albedo.width,
            sh: albedo.height,
            x: Math.round(prop.x - ax),
            y: Math.round(prop.y - ay),
            width: albedo.width,
            height: albedo.height,
            material: materialClassId(assets.getMaterialMetadata?.(resolvedId)?.materialClass || 'stone'),
            elevation: 0.34,
            emissive: 0,
            emissiveGate: gate,
            occluder: 0,
            footY: standing ? Math.round(prop.y) : undefined,
            supportH: standing ? BAKED_REDRAW_SUPPORT_H : 0,
            textureRevision: textureKey,
            sidecarRevision: textureKey,
            sequence: -0.5,
            sourceKind: 'individual',
        });
    }
    return records;
}

// 3.7 — the lit mirror accents (CoastBake `mirrorAccentLayers`): one record
// per landmark glass group right after the terrain, on the accent texels
// only, with an all-emitter sidecar that carries no emission of its own, so
// a lit room's mirrored window skips the grade at its room's gate (the
// scene pass's emitter rule) and a dark room's stays the baked, graded pane.
// Water material: no pool, bounce or wet weather lands on it.
const MIRROR_ACCENT_MATERIAL = materialClassId('water');

function mirrorAccentRecords(renderer, records) {
    const atmosphere = renderer._lastAtmosphere;
    // EN-7 — the rain breaks an accent where it breaks its mirror (the
    // shaders' `u_mirrorBreak`, the same value at every ladder level).
    const drop = mirrorStormDrop(atmosphere?.weather, atmosphere);
    for (const whole of mirrorAccentLayers(renderer)) {
        const gate = mirrorAccentGate(renderer, whole, atmosphere);
        if (!(gate > 0.02)) continue;
        const layer = mirrorAccentRainCut(whole, drop);
        if (!layer) continue;
        records.push({
            id: whole.key,
            stableKey: whole.key,
            textureKey: layer.key,
            sidecarKey: `${layer.key}:channels`,
            source: layer.canvas,
            materialSource: null,
            emissiveSource: layer.emissive,
            occluderSource: null,
            sourceWidth: layer.w,
            sourceHeight: layer.h,
            sx: 0,
            sy: 0,
            sw: layer.w,
            sh: layer.h,
            x: layer.x,
            y: layer.y,
            width: layer.w,
            height: layer.h,
            material: MIRROR_ACCENT_MATERIAL,
            elevation: 0,
            emissive: 0,
            emissiveGate: gate,
            occluder: 0,
            textureRevision: layer.key,
            sidecarRevision: layer.key,
            sequence: -0.55,
            sourceKind: 'individual',
        });
    }
}

// 2.1 / V5 — terrain-baked props that hold water (the rune fountain on the
// Archive lawn, the well): the terrain's quarter-resolution class map paints
// their basin as the ground under them, so a brazier pool would lay its
// ground tint on the water. One record per prop redraws its water texels only
// (blue-dominant on the authored sprite) right after the terrain, with a
// material sidecar marking them as water, which the light loop keeps out of
// every diffuse pool. Everything else stays the terrain bake's own pixels
// and class, so a cache prop baked in front of the basin is never covered.
const CACHE_WATER_PROPS = new Set(['prop.runeFountain', 'prop.plazaFountain', 'prop.archiveCistern', 'prop.well']);
const CACHE_WATER_GROUND_CLASS = 7;

function cacheWaterRecords(renderer) {
    const assets = renderer.assets;
    const records = [];
    for (const prop of cacheLayerProps()) {
        if (!CACHE_WATER_PROPS.has(prop.id)) continue;
        const image = assets.get?.(prop.id);
        if (!image?.width) continue;
        const version = assets.assetVersion || 0;
        const waterKey = `cache-water:${prop.id}:${version}`;
        const materialSource = waterMaterialMap(image, waterKey);
        if (!materialSource) continue;
        // 5.2 — the terrain bakes the prop's winter state (PropWinter: the
        // well's roof snow): its water texels come from that one, found on
        // the authored sprite.
        const winter = renderer.propWinter?.image?.(prop.id) || null;
        const textureKey = winter ? `${waterKey}:${renderer.propWinter.key}` : waterKey;
        const [ax, ay] = assets.getAnchor(prop.id);
        const key = `cache-water:${prop.id}:${prop.tileX},${prop.tileY}`;
        const source = maskedSource(winter || image, materialSource, key, textureKey);
        records.push({
            id: key,
            stableKey: key,
            textureKey,
            sidecarKey: `${textureKey}:channels`,
            source,
            materialSource,
            emissiveSource: null,
            occluderSource: null,
            sourceWidth: image.width,
            sourceHeight: image.height,
            sx: 0,
            sy: 0,
            sw: image.width,
            sh: image.height,
            x: Math.round(prop.x - ax),
            y: Math.round(prop.y - ay),
            width: image.width,
            height: image.height,
            material: CACHE_WATER_GROUND_CLASS,
            elevation: 0,
            emissive: 0,
            occluder: 0,
            textureRevision: textureKey,
            sidecarRevision: textureKey,
            sequence: -0.6,
            sourceKind: 'individual',
        });
    }
    return records;
}

// BR-6 — the landmark bridges are baked into the terrain too. A bridge sprite
// with an emissive sidecar (the south bridge's candle flames, derived over
// its declared light points) redraws only its sidecar's texels, from the
// drawn sprite (authored or winter), right after the terrain: the flames
// become emitters on their own material whatever the terrain class under
// them (part of the bridge stands over water-class texels), and everything
// drawn later (villagers, the near-rail slices) still covers them. Only
// while IsometricRenderer `bridgeLightsLit` (the step its light points
// share): unlit, there is no record and the terrain's own texels stand, so
// the day frame is untouched. GPU material companions only (Canvas takes
// `drawCanvasEmitterCuts`).
const BRIDGE_FLAME_MATERIAL = materialClassId('fire');

function bridgeEmitterRecords(renderer, records) {
    if (typeof document === 'undefined') return;
    for (const { key, textureKey, source, sidecar, x, y, w, h } of bridgeFlames(renderer)) {
        records.push({
            id: key,
            stableKey: key,
            textureKey,
            sidecarKey: `${textureKey}:channels`,
            source,
            materialSource: null,
            emissiveSource: sidecar,
            occluderSource: null,
            sourceWidth: w,
            sourceHeight: h,
            sx: 0,
            sy: 0,
            sw: w,
            sh: h,
            x,
            y,
            width: w,
            height: h,
            material: BRIDGE_FLAME_MATERIAL,
            elevation: 0,
            emissive: 0,
            emissiveGate: 1,
            occluder: 0,
            textureRevision: textureKey,
            sidecarRevision: textureKey,
            sequence: -0.5,
            sourceKind: 'individual',
        });
    }
}

function* bridgeFlames(renderer) {
    const assets = renderer.assets;
    for (const span of renderer.bridgeSpans || []) {
        const id = renderer._bridgeSpriteId?.(span);
        if (!id || !hasEmissiveSidecar(assets, id) || renderer.bridgeLightsLit?.(span) !== true) continue;
        const sidecar = assets.getCompanion?.(id, 'emissive');
        const placement = sidecar ? renderer._bridgeSpritePlacement?.(span) : null;
        if (!placement) continue;
        const { w, h } = placement.dims;
        const winter = placement.img !== assets.get?.(id);
        const textureKey = `bridge-emitter:${id}:${assets.assetVersion || 0}${winter ? `:${renderer.propWinter?.key}` : ''}`;
        const key = `bridge-emitter:${span.id || id}`;
        yield { key, textureKey, source: maskedSource(placement.img, sidecar, key, textureKey), sidecar,
            x: placement.x, y: placement.y, w, h };
    }
    const farm = farmBridgeFlames(renderer);
    if (farm) yield farm;
}
