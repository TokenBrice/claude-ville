import { finite } from '../../../domain/utils/ColorMath.js';
import { agentPaletteLut, canvasOverflowRecord, finishAgentLayerFrame } from '../AgentLayerRecords.js';
import {
    DAYLIGHT_PASSIVE_CORE_SCALE,
    GPU_RECORD_FLAGS,
    effectBudgetMode,
    assignGpuRecordV9Fields,
    normalizeGpuRecord,
    validGpuRecord,
    isDaytimeHighEnergyBuilding,
    materialClassId,
    setAttentionLightFocus,
} from './GpuWorldPolicy.js';
import { sourceEnergyFor } from '../AtmosphereState.js';
import { MAP_SIZE } from '../../../config/constants.js';
import { buildingCenterToWorld, tileToWorld, TILE_HALF_HEIGHT, TILE_HALF_WIDTH } from '../Projection.js';
import { offshoreSceneryRecords } from '../OffshoreScenery.js';
import { landmarkFootprint } from '../FootprintField.js';
import { ownerSlotFor } from '../LightSourceRegistry.js';
import { lookStrength } from '../LookStrengths.js';
import { lampSilhouetteFor, setLampSilhouetteMode } from '../RakingLight.js';
import { lampSilhouetteRecords, releaseLampSilhouettes, selectLampCasters } from '../LampSilhouette.js';
import {
    atlasSourceRect,
    shouldUseAtlasForCategory,
} from '../AssetManager.js';
import { getBuildingVisual } from '../BuildingVisualRegistry.js';
import { paintCoastWaterMaterial } from '../CoastBake.js';
import { GROUND_CLASS, paintGroundMaterial } from '../GroundBake.js';
import { castLightingFor, frameShadeLayer, stampCastFor, structureCast, treeCast, TREE_CAST_ALPHA } from '../RakingLight.js';
import { shadeSelfProp } from '../ShadeField.js';
import { BAKED_REDRAW_SUPPORT_H, cacheEmitterRecords } from '../EmitterCuts.js';
import { roomGlintMask } from '../RoomGlass.js';
import { TREE_SPRITES, treeSpriteKey } from '../FoliageRenderer.js';
import { IDLE_FRAMES, WALK_FRAMES } from '../SpriteSheet.js';

const PILOT_PROP_IDS = Object.freeze(['prop.lantern', 'prop.plazaBrazier', 'prop.plazaBrazier.lit', 'prop.bridgeLanternPost']);
const PILOT_PROP_ID_SET = new Set(PILOT_PROP_IDS);
const TERRAIN_TILE_SOURCES = Object.freeze([
    Object.freeze({ tiles: 'deepWaterTiles', id: 'terrain.shallow-deep' }),
    Object.freeze({ tiles: 'waterTiles', id: 'terrain.shore-shallow' }),
    Object.freeze({ tiles: 'shoreTiles', id: 'terrain.grass-shore' }),
    Object.freeze({ tiles: 'townSquareTiles', id: 'terrain.cobble-square' }),
    Object.freeze({ tiles: 'mainAvenueTiles', id: 'terrain.grass-cobble' }),
    Object.freeze({ tiles: 'pathTiles', id: 'terrain.grass-dirt' }),
    Object.freeze({ tiles: 'dirtPathTiles', id: 'terrain.grass-dirt' }),
    Object.freeze({ tiles: 'bridgeTiles', id: null, materialClass: 'timber' }),
]);

const MATERIAL_BY_BUILDING = Object.freeze({
    command: 'stone',
    taskboard: 'timber',
    archive: 'stone',
    mine: 'stone',
    forge: 'stone',
    harbor: 'timber',
    watchtower: 'stone',
    tavern: 'stone',
    portal: 'stone',
});

// V9 `landmarkId` (instance loc5.y, uint16): 0 = not a landmark. A stable id
// per landmark type, never reordered; 2.2's RG8 footprint field writes the
// same id into G so a receiver can skip its own footprint.
export const GPU_LANDMARK_IDS = Object.freeze({
    command: 1,
    taskboard: 2,
    archive: 3,
    mine: 4,
    forge: 5,
    harbor: 6,
    watchtower: 7,
    tavern: 8,
    portal: 9,
});

// Provider identity is layered over authored sprite channels. These profiles
// are only deterministic defaults for agent records that do not name a
// material; authored record/atlas values remain authoritative. Unknown
// providers use the material contract's safe albedo-only fallback.
// Look `nl1` — the landmarks that take the firelight ramp beyond Command, on
// the tuned landing (Firelight.js: ground texels to the pools, warm light
// only, a door lights its own reveal, its own fire's first course). Judged
// at 22:00, z2/z3, with workers (s4a-firelight boards). Off: the Harbor (a
// street lamp one tile from the quay lays a hard-edged ochre slab on the
// quay's stone face) and the Mine (its cave mouth's warm glow lands as a
// flat brown course, darker than today), the Portal (its own lilac wash is
// lost to the warm-only rule) and the Archive (its right door jamb becomes
// a flat orange post).
export const RAMP_LANDMARKS = new Set(['forge', 'tavern', 'taskboard', 'watchtower']);

export const DEFAULT_PROVIDER_MATERIAL_CLASS = 'unlit';
export const PROVIDER_MATERIAL_PROFILES = Object.freeze({
    antigravity: Object.freeze({ defaultMaterialClass: 'glass-rune' }),
    claude: Object.freeze({ defaultMaterialClass: 'fabric' }),
    codex: Object.freeze({ defaultMaterialClass: 'metal' }),
    gemini: Object.freeze({ defaultMaterialClass: 'glass-rune' }),
    git: Object.freeze({ defaultMaterialClass: 'unlit' }),
    grok: Object.freeze({ defaultMaterialClass: 'fabric' }),
    kimi: Object.freeze({ defaultMaterialClass: 'fabric' }),
    omp: Object.freeze({ defaultMaterialClass: 'fabric' }),
    opencode: Object.freeze({ defaultMaterialClass: 'fabric' }),
    deepseek: Object.freeze({ defaultMaterialClass: 'earth' }),
    zai: Object.freeze({ defaultMaterialClass: 'fabric' }),
});

export function gpuMaterialNameForProvider(provider) {
    const key = String(provider || '').trim().toLowerCase();
    return PROVIDER_MATERIAL_PROFILES[key]?.defaultMaterialClass
        || DEFAULT_PROVIDER_MATERIAL_CLASS;
}

// The renderer reuses its lists immediately. Keep two previous generations
// of individual records intact for frame comparisons and capture readers.
// Trim the tail on reuse so a crowded view cannot pin its sources forever.
function beginScenePool(renderer) {
    if (!renderer) return [];
    const pools = renderer._gpuScenePools ||= [[], [], []];
    const index = renderer._gpuScenePoolIndex ?? 0;
    renderer._gpuScenePoolIndex = (index + 1) % pools.length;
    return pools[index];
}

// Only closed-shape prop and building producers use these slots. They write
// every source, rect, key, response and sequence field. Reset all optional
// surface, depth, mirror and channel state before emitting any child layers.
function opaqueRecord(frame) {
    const index = frame.used++;
    const record = frame.pool[index] ||= {
        id: '', stableKey: '', textureKey: '', sidecarKey: '', sourceKind: '',
        source: null, materialSource: null, emissiveSource: null, occluderSource: null,
        sourceWidth: 0, sourceHeight: 0, sx: 0, sy: 0, sw: 0, sh: 0,
        x: 0, y: 0, width: 0, height: 0, alpha: 1, blend: 'normal',
        material: 0, elevation: 0, emissive: 0, emissiveGate: 1, occluder: 0,
        sequence: 0, textureRevision: null, sidecarRevision: null,
        materialRevision: null, emissiveRevision: null, textureUpdates: null,
        materialTextureUpdates: null, emissiveTextureUpdates: null, occluderTextureUpdates: null,
        terrainPlanes: undefined, ownerSlot: 0, recolorRow: 0, depthKey: 0,
        prenormalized: false, pageableNormalized: false, pageLayer: -1,
    };
    record.flags = record.meta = record.ownerSlot = record.recolorRow = 0;
    record.depthSortY = record.writesDepth = undefined;
    record.pageable = true;
    record.pageX = record.pageY = undefined;
    record.surfacePage = record.surfaceKey = record.surfaceSource = record.surfaceOffset = undefined;
    record.sublayerRank = record.shaftReceiver = record.windEmitters = undefined;
    record.mirrorSource = record.mirrorColumns = record.mirrorProxy = undefined;
    record.supportH = 0;
    record.footY = record.frontCornerX = record.frontCornerY = undefined;
    record.surfaceCode = record.faceGrade = record.goldenRim = record.sunSelf = undefined;
    record.alpenglowRow = undefined;
    record.daytimeEmitter = record.paletteRamp = false;
    record.landmarkId = 0;
    record.materialRevision = record.emissiveRevision = null;
    record.textureUpdates = record.materialTextureUpdates = record.emissiveTextureUpdates = record.occluderTextureUpdates = null;
    return record;
}

function finalizeSceneRecord(record, opaque = false) {
    // Opaque producers already have material ids, complete source rectangles
    // and fixed response defaults. Leave malformed geometry to the generic
    // normalizer and keep one shared implementation of V9 flag packing.
    let valid;
    if (opaque && validGpuRecord(record)
        && record.sourceWidth >= 1 && record.sourceHeight >= 1
        && Number.isFinite(record.sourceWidth) && Number.isFinite(record.sourceHeight)
        && Number.isFinite(record.sx) && Number.isFinite(record.sy)
        && Number.isFinite(record.sw) && Number.isFinite(record.sh)
        && Number.isFinite(record.width) && Number.isFinite(record.height)
        && typeof record.textureKey === 'string' && record.textureKey) {
        valid = true;
        record.textureRevision ??= null;
        record.sidecarRevision ??= null;
        record.elevation = Math.max(0, Math.min(1, record.elevation));
        record.emissive = Math.max(0, Math.min(2, record.emissive));
        record.occluder = Math.max(0, Math.min(1, record.occluder));
        record.emissiveGate = Math.max(0, Math.min(1, finite(record.emissiveGate, 1)));
        record.supportH = finite(record.supportH);
        assignGpuRecordV9Fields(record, record, 1, 'normal');
    } else {
        normalizeGpuRecord(record, record.sequence, record);
        valid = validGpuRecord(record);
    }
    record.pageLayer = -1;
    const mayPage = !record.materialSource && !record.emissiveSource && !record.occluderSource
        && !record.sidecarKey && record.pageable && !(record.flags & GPU_RECORD_FLAGS.screenSpace);
    record.prenormalized = valid && !mayPage;
    record.pageableNormalized = valid && mayPage;
    return record;
}

// Per-sprite immutable descriptor cache for static props (keyed by sprite ->
// Map<partKey, descriptor>). Revalidated on asset, cache, geometry or atlas
// policy changes; dynamic per-frame state (depth, sequence, emitter gate, cast
// shadows, surface registration, harbor mirror tagging) composes at emission.
const _propDescriptorCache = new WeakMap();

function materialForProp(sprite = {}) {
    const id = String(sprite.id || '').toLowerCase();
    if (/tree|bush|flower|reed|lilypad|hedge|root|mangrove/.test(id)) return 'foliage';
    if (/ship|boat|crate|cart|stall|rack|gate|wall|bridge|dock|sign|board/.test(id)) return 'timber';
    // The harbor beacon buoy is a brass cage over an unlit float: it casts no
    // light and has no lit pixels, so it is metal, never a whole-sprite glow.
    if (/lantern|brazier|beacon|fire/.test(id)) return /buoy/.test(id) ? 'metal' : 'fire';
    if (/ore|metal|crane/.test(id)) return 'metal';
    if (/stone|boulder|monument|well|fountain|shrine|rune/.test(id)) return 'stone';
    return 'earth';
}

function sidecarFor(assets, id, kind = 'material') {
    if (!assets || !id) return null;
    return assets.getSidecar?.(id, kind)
        || assets.getMaterialSidecar?.(id, kind)
        || assets.get?.(`${id}.${kind}`)
        || null;
}

function surfaceFor(assets, id) {
    if (!assets || !id) return null;
    return assets.getSurface?.(id) || sidecarFor(assets, id, 'surface') || null;
}

function resolveSurfacePage(assets, id, minW = 0, minH = 0) {
    const surface = surfaceFor(assets, id);
    const page = surface?.source ?? surface;
    const dx = surface?.offsetX || 0;
    const dy = surface?.offsetY || 0;
    if (!page || page.complete === false || dx < 0 || dy < 0) return null;
    if (!(page.width > 0) || !(page.height > 0) || page.width > 512 || page.height > 512) return null;
    if (minW > 0 && page.width < dx + minW) return null;
    if (minH > 0 && page.height < dy + minH) return null;
    return { page, dx, dy };
}

function propSurfaceAssetId(sprite, cached) {
    if (!sprite) return null;
    if (sprite.parapetSpriteId) return sprite.parapetSpriteId;
    if (sprite.id === 'fantasy.tree') {
        const key = typeof cached?.textureKey === 'string' && cached.textureKey.startsWith('tree:')
            ? cached.textureKey.slice(5).split('|')[0]
            : null;
        if (key && TREE_SPRITES[key]?.id) return TREE_SPRITES[key].id;
        if (sprite.tree?.species === 'ash') return 'veg.tree.ash.world';
        if (sprite.tree?.sprite) return sprite.tree.sprite;
        if (sprite.tree) {
            const resolvedKey = treeSpriteKey(sprite.tree);
            if (resolvedKey && TREE_SPRITES[resolvedKey]?.id) return TREE_SPRITES[resolvedKey].id;
        }
    }
    return sprite.id || null;
}

// B.2 / V9 — the packed geometry map (flag 32 `packedGeometry`) from straight
// RGBA material and occluder pixels: R material id (255 = no material), G
// occluder height, B occlusion strength (0 = no geometry; an authored 0
// packs as 1), A presence. It replaces the occluder companion, so it never
// carries 2.3 surface codes; emissive stays its own RGBA channel.
export function packGeometryPixels(material = null, occluder = null, pixelCount = null, indexed = false) {
    const requestedPixels = pixelCount == null ? NaN : Number(pixelCount);
    const pixels = Number.isFinite(requestedPixels)
        ? Math.max(0, Math.floor(requestedPixels))
        : Math.ceil(Math.max(Number(material?.length) || 0, Number(occluder?.length) || 0) / 4);
    const packed = new Uint8ClampedArray(pixels * 4);
    for (let index = 0; index < packed.length; index += 4) {
        const materialPresent = (material?.[index + 3] || 0) > 0;
        const geometryPresent = (occluder?.[index + 3] || 0) > 0;
        if (!materialPresent && !geometryPresent) continue;
        packed[index] = materialPresent ? material[index] : 255;
        packed[index + 1] = geometryPresent ? occluder[index] : 0;
        packed[index + 2] = indexed
            ? (((materialPresent ? material[index+1] : 0) & 63) << 1) | Number(geometryPresent)
            : geometryPresent ? Math.max(1, occluder[index + 1]) : 0;
        packed[index + 3] = 255;
    }
    return packed;
}

function packedLandmarkChannels(renderer, id, { crop = false } = {}) {
    const assets = renderer?.assets;
    const resolved = assets?.resolveMaterialChannels?.(id, null, {
        crop,
        kind: 'landmark',
        onScreen: true,
    });
    if (resolved?.ready && resolved.origin !== 'fallback') {
        if (crop && resolved.layout === 'atlas-rect') return null;
        return {
            material: resolved.material,
            occluder: resolved.occluder,
            emissive: resolved.emissive,
            revision: resolved.revision,
            origin: resolved.origin,
            layout: resolved.layout,
            frame: resolved.frame,
        };
    }
    const material = sidecarFor(assets, id, 'material');
    const emissive = sidecarFor(assets, id, 'emissive');
    if (!material && !emissive) return null;
    return {
        material,
        emissive,
        occluder: sidecarFor(assets, id, 'occluder'),
        revision: `${assets?.assetVersion || ''}:${id}:sidecars`,
        origin: 'sidecar',
        layout: 'sidecar',
    };
}

// The material/emissive sidecar cache key is scoped to the atlas page, because
// one whole-page channel image is shared by every frame packed into that page.
// A per-record revision would re-upload the whole channel page whenever
// the next batch binds a different record from that same atlas.
function atlasChannelRevision(assets, atlasId) {
    return `${assets?.assetVersion || ''}::${atlasId}::channels`;
}

function terrainSourceHasAuthoredChannels(assets, source) {
    if (!source?.id || !assets) return false;
    if (typeof assets.resolveMaterialChannels === 'function') {
        const resolved = assets.resolveMaterialChannels(source.id);
        return resolved?.origin === 'sidecar' || resolved?.origin === 'atlas';
    }
    return Boolean(
        sidecarFor(assets, source.id, 'material')
        || sidecarFor(assets, source.id, 'emissive')
        || assets.getAtlasFrame?.(source.id),
    );
}

function paintTerrainClassMap(ctx, renderer, cached, scale, sources) {
    const colorFor = (name) => `rgba(${materialClassId(name)},0,0,1)`;
    ctx.fillStyle = colorFor('earth');
    ctx.fillRect(0, 0, ctx.canvas.width, ctx.canvas.height);
    // Each tile diamond is filled as whole-pixel row spans, never an
    // anti-aliased path: an AA edge blends two class ids into a third one
    // (earth 6 over water 8 left cobble 7 along every water tile's rim,
    // which the coast pass keeps as paving, so the map-diamond edge lit a
    // dotted row of land-lit water, 3.3).
    const drawTiles = (tiles, material) => {
        ctx.fillStyle = colorFor(material);
        for (const key of tiles || []) {
            const [tileX, tileY] = String(key).split(',').map(Number);
            if (!Number.isFinite(tileX) || !Number.isFinite(tileY)) continue;
            const point = tileToWorld(tileX, tileY);
            const cx = (point.x - cached.bounds.x) * scale;
            const cy = (point.y - cached.bounds.y) * scale;
            const halfW = Math.max(1, TILE_HALF_WIDTH * scale + 0.5);
            const halfH = Math.max(1, TILE_HALF_HEIGHT * scale + 0.5);
            const x = Math.round(cx);
            const midY = Math.round(cy);
            const top = Math.round(cy - halfH);
            const bottom = Math.round(cy + halfH);
            const spanW = Math.round(cx + halfW) - x;
            const reachUp = Math.max(1, midY - top);
            const reachDown = Math.max(1, bottom - midY);
            for (let y = top; y < bottom; y++) {
                const centre = y + 0.5 - midY;
                const span = Math.round(spanW * (1 - Math.abs(centre) / (centre < 0 ? reachUp : reachDown)));
                if (span > 0) ctx.fillRect(x - span, y, span * 2, 1);
            }
        }
    };
    for (const source of sources) {
        const tiles = renderer[source.tiles];
        if (!tiles) continue;
        const materialName = source.materialClass
            || renderer.assets?.getMaterialMetadata?.(source.id)?.materialClass
            || 'earth';
        drawTiles(tiles, materialName);
    }
}

// 3.2 — land classes follow the ground bake's organic edges (paving →
// cobble, earth and grass → earth, sand keeps the shore sheet's class).
function paintGroundClass(ctx, renderer, cached, scale, sandMaterial) {
    const earth = materialClassId('earth');
    const cobble = materialClassId('cobble');
    const sand = materialClassId(sandMaterial);
    const idForClass = {
        [GROUND_CLASS.GRASS]: earth,
        [GROUND_CLASS.DIRT]: earth,
        [GROUND_CLASS.ROAD]: cobble,
        [GROUND_CLASS.PLAZA]: cobble,
        [GROUND_CLASS.SAND]: sand,
    };
    paintGroundMaterial(ctx, renderer, cached, scale, idForClass);
}

// 3.4 — the water class follows the coast field, not the tile diamonds, so
// GPU shimmer, night mood and reflections stop at the organic shoreline.
function paintCoastWaterClass(ctx, renderer, cached, scale) {
    const water = materialClassId('water');
    const earth = materialClassId('earth');
    paintCoastWaterMaterial(ctx, renderer, cached, scale, water, earth, [earth, materialClassId('foliage')]);
}

function composeProceduralTerrainMaterial(renderer, cached) {
    const scale = 0.25;
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.ceil(cached.canvas.width * scale));
    canvas.height = Math.max(1, Math.ceil(cached.canvas.height * scale));
    const ctx = canvas.getContext('2d', { alpha: true, willReadFrequently: true });
    ctx.imageSmoothingEnabled = false;
    paintTerrainClassMap(ctx, renderer, cached, scale, [
        { tiles: 'pathTiles', materialClass: 'cobble' },
        { tiles: 'dirtPathTiles', materialClass: 'earth' },
        { tiles: 'waterTiles', materialClass: 'water' },
        { tiles: 'bridgeTiles', materialClass: 'timber' },
    ]);
    paintGroundClass(ctx, renderer, cached, scale, 'earth');
    paintCoastWaterClass(ctx, renderer, cached, scale);
    return canvas;
}

function composeAuthoredTerrainMaterial(renderer, cached) {
    const scale = 0.25;
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.ceil(cached.canvas.width * scale));
    canvas.height = Math.max(1, Math.ceil(cached.canvas.height * scale));
    const ctx = canvas.getContext('2d', { alpha: true, willReadFrequently: true });
    ctx.imageSmoothingEnabled = false;
    paintTerrainClassMap(ctx, renderer, cached, scale, TERRAIN_TILE_SOURCES);
    paintGroundClass(ctx, renderer, cached, scale,
        renderer.assets?.getMaterialMetadata?.('terrain.grass-shore')?.materialClass || 'earth');
    paintCoastWaterClass(ctx, renderer, cached, scale);
    return canvas;
}

function terrainMaterialSidecar(renderer, cached) {
    if (!cached?.canvas || !cached?.bounds || typeof document === 'undefined') return null;
    const authored = TERRAIN_TILE_SOURCES.some((source) => (
        terrainSourceHasAuthoredChannels(renderer?.assets, source)
    ));
    const cacheToken = renderer.terrainCacheKey || '';
    const authoredRevision = `${cacheToken}:terrain-material:authored`;
    const proceduralRevision = `${cacheToken}:terrain-material:procedural`;
    if (authored && renderer._gpuTerrainAuthoredMaterial?.revision === authoredRevision) {
        renderer._gpuTerrainMaterialOrigin = 'authored';
        return renderer._gpuTerrainAuthoredMaterial.canvas;
    }
    if (authored && renderer.assets?.enqueueDerivedArt) {
        const generation = renderer.assets.derivedArtGeneration;
        renderer.assets.enqueueDerivedArt({
            key: authoredRevision,
            kind: 'landmark',
            onScreen: true,
            build: () => {
                if (generation !== renderer.assets?.derivedArtGeneration) return;
                if (typeof document === 'undefined') return;
                const canvas = composeAuthoredTerrainMaterial(renderer, cached);
                if (generation !== renderer.assets?.derivedArtGeneration) {
                    canvas.width = 0;
                    canvas.height = 0;
                    return;
                }
                renderer._gpuTerrainAuthoredMaterial = { canvas, revision: authoredRevision };
            },
        });
    }
    if (renderer._gpuTerrainMaterialSidecar?.revision === proceduralRevision) {
        renderer._gpuTerrainMaterialOrigin = authored ? 'authored-pending' : 'procedural';
        return renderer._gpuTerrainMaterialSidecar.canvas;
    }
    const canvas = composeProceduralTerrainMaterial(renderer, cached);
    renderer._gpuTerrainMaterialSidecar = { canvas, revision: proceduralRevision };
    renderer._gpuTerrainMaterialOrigin = authored ? 'authored-pending' : 'procedural';
    return canvas;
}

// B.2 — the resident path holds the terrain bake only as a texture: once the
// GPU reports this bake's upload, the CPU canvas is released and a same-size
// GPU-resident stand-in keys the record; if that texture is gone (context
// loss, eviction) the stand-in is dropped and the canvas re-bakes here.
// The village's full-tile solid planes fit in one 40×40 RGBA8 lookup.
const terrainPlanes = new WeakMap();
export function terrainPlaneTexture(registry) {
    if (!registry) return null;
    if (terrainPlanes.has(registry)) return terrainPlanes.get(registry);
    const data = new Uint8Array(MAP_SIZE * MAP_SIZE * 4);
    for (const surface of registry.surfaces) {
        if (!surface.plane16.some(Boolean) || surface.underside16 !== null) continue;
        const [base, du, dv] = surface.plane16;
        data.set([128 + base / 16, 128 + du / 16, 128 + dv / 16,
            surface.kind === 'water' ? 2 : 1], 4 * surface.tile);
    }
    const texture = { width: MAP_SIZE, height: MAP_SIZE, format: 'rgba8', revision: registry.revision, data };
    terrainPlanes.set(registry, texture);
    return texture;
}

function recordForTerrain(renderer) {
    let cached = renderer?._getTerrainCache?.({ allowResident: true });
    if (!cached?.canvas || !cached?.bounds) return null;
    const textureKey = `terrain:${renderer.terrainCacheKey || 'static'}`;
    const revision = renderer.terrainCacheKey || null;
    const uploaded = renderer.gpuWorld?.hasResidentTexture?.(textureKey, revision) === true;
    if (cached.resident && !uploaded) {
        renderer.dropTerrainResident?.();
        cached = renderer._getTerrainCache();
        if (!cached?.canvas) return null;
    } else if (!cached.resident && uploaded && renderer.releaseTerrainCanvas) {
        renderer.releaseTerrainCanvas();
        cached = renderer._getTerrainCache({ allowResident: true });
        if (!cached?.canvas) return null;
    }
    const { canvas, bounds } = cached;
    const materialSource = terrainMaterialSidecar(renderer, cached);
    return finalizeSceneRecord({
        id: 'terrain:static',
        stableKey: 'terrain:static',
        terrainPlanes: terrainPlaneTexture(renderer.surfaceRegistry),
        surfaceOffset: renderer.surfaceRegistry?.heightRange,
        frontierCoast: renderer._coastBake?.exposure ? renderer._coastBake : null,
        spillwaySplashes: renderer._spillwaySplashes,
        harborTiles: renderer.harborWaterApronTiles,
        waterMeta: renderer.waterMeta,
        textureKey,
        source: canvas,
        materialSource,
        sidecarKey: 'terrain:material',
        sourceWidth: canvas.width,
        sourceHeight: canvas.height,
        sx: 0,
        sy: 0,
        sw: canvas.width,
        sh: canvas.height,
        x: bounds.x,
        y: bounds.y,
        width: bounds.w,
        height: bounds.h,
        material: materialClassId('earth'),
        elevation: 0,
        emissive: 0,
        occluder: 0,
        reliefMaterial: Boolean(renderer?.gpuWorld?.frontierEnabled),
        textureRevision: revision,
        sidecarRevision: renderer._gpuTerrainAuthoredMaterial?.revision
            || renderer._gpuTerrainMaterialSidecar?.revision
            || null,
        sequence: -1,
        sourceKind: 'individual',
    });
}

// 0.10 — the ground haze: the same world-locked stepped field the Canvas
// path draws (WorldFrameRenderer `ensureHazeField`), one record over its own
// world rect, laid source-over at the stepped strength. The texture uploads
// once per field bake (`textureRevision` is the bake key), never per pan.
function recordForHaze(renderer) {
    const field = renderer?._hazeField;
    const strength = finite(renderer?._gpuHazeStrength, 0);
    if (!field?.canvas || !(field.w > 0) || !(field.h > 0) || strength <= 0) return null;
    return finalizeSceneRecord({
        id: 'ground:haze',
        stableKey: 'ground:haze',
        textureKey: 'ground-haze-field',
        source: field.canvas,
        sourceWidth: field.canvas.width,
        sourceHeight: field.canvas.height,
        sx: 0,
        sy: 0,
        sw: field.canvas.width,
        sh: field.canvas.height,
        x: field.x,
        y: field.y,
        width: field.w,
        height: field.h,
        alpha: Math.min(1, strength),
        material: materialClassId('default'),
        elevation: 0,
        emissive: 0,
        occluder: 0,
        pageable: false,
        textureRevision: field.key || null,
        sequence: -0.9,
        sourceKind: 'individual',
    });
}

// LA-6a / LA-6b — the sky's rare phenomena on the far sea (SkyRenderer
// `farSeaLayers`, computed once per frame by the frame renderer): one ground
// record per world stamp, right after the terrain. A stamp's texture key is
// its own (the bow; a ribbon's phase), so a phase step swaps textures and
// each uploads once per bake (`textureRevision` is the bake key). Fog never
// lies with them (a bow needs a cleared sky, an aurora cover ≤ 0.35) and the
// ground cues are on land, so the later inserts may land either side.
function farSeaRecords(renderer, records) {
    const layers = renderer?._farSeaLayers;
    if (!layers?.length) return;
    const pool = renderer._farSeaRecordPool || (renderer._farSeaRecordPool = []);
    for (let index = 0; index < layers.length; index++) {
        const layer = layers[index];
        const record = pool[index] || (pool[index] = {
            material: materialClassId('default'),
            elevation: 0,
            emissive: 0,
            occluder: 0,
            sequence: -0.95,
            sourceKind: 'individual',
            sx: 0,
            sy: 0,
            // A world-px stamp (not V9 screenSpace): kept off the albedo page.
            pageable: false,
        });
        record.id = `ground:far-sea:${layer.id}`;
        record.stableKey = record.id;
        record.textureKey = record.id;
        record.source = layer.canvas;
        record.sourceWidth = layer.canvas.width;
        record.sourceHeight = layer.canvas.height;
        record.sw = layer.canvas.width;
        record.sh = layer.canvas.height;
        record.x = layer.x;
        record.y = layer.y;
        record.width = layer.width;
        record.height = layer.height;
        record.alpha = Math.min(1, Math.max(0, layer.alpha));
        record.textureRevision = layer.key;
        record.flags = 0;
        records.push(finalizeSceneRecord(record));
    }
}

function frameStampCast(renderer, frameCtx) {
    if (!frameCtx) return stampCastFor(castLightingFor(renderer?._lastAtmosphere));
    if (!frameCtx.hasCast) {
        frameCtx.cast = stampCastFor(castLightingFor(renderer?._lastAtmosphere));
        frameCtx.hasCast = true;
    }
    return frameCtx.cast;
}

// 1.5 — building ground casts: one stepped stamp per building, baked by
// RakingLight per sun bucket (longer and violet at golden hour and sunrise)
// and shared with the Canvas fallback. `textureRevision` is the bucket key,
// so the texture uploads only when the sun moves a bucket.
function emitBuildingShadow(renderer, drawable, sequence, frameCtx, records) {
    if (drawable?.kind === 'building-front') return;
    if (drawable?.kind === 'building-column' && (drawable.column?.index || 0) > 0) return;
    const building = drawable?.building;
    const grounding = getBuildingVisual(building?.type)?.grounding;
    const contact = grounding?.contact;
    if (grounding?.shadow === 'none' || !(contact?.width > 0) || !(contact?.depth > 0)) return;
    const cast = frameStampCast(renderer, frameCtx);
    const buildingId = String(building?.type || drawable?.entry?.id || sequence).replace(/^building\./, '');
    const baked = structureCast(buildingId, grounding, contact, cast);
    if (!baked) return;
    const source = baked.canvas;
    records.push({
        id: `ground:building:${buildingId}`,
        stableKey: `ground:building:${buildingId}`,
        textureKey: `building-ground-shadow:${buildingId}`,
        source,
        sourceWidth: source.width,
        sourceHeight: source.height,
        sx: 0,
        sy: 0,
        sw: source.width,
        sh: source.height,
        x: Math.round(finite(drawable.wx) + finite(contact.offsetX) + baked.offsetX),
        y: Math.round(finite(drawable.wy) + finite(contact.offsetY) + baked.offsetY),
        width: source.width,
        height: source.height,
        alpha: cast.alpha * finite(contact.opacity, 0.75),
        material: materialClassId('default'),
        elevation: 0,
        occluder: 0,
        emissive: 0,
        sequence: sequence - 0.5,
        // 2.9 — held faint and broken by the ripple rows over painted water.
        groundCast: true,
        textureRevision: baked.key,
        sourceKind: 'individual',
    });
}

// 1.5 — a tree's ground cast from its trunk base (RakingLight `treeCast`),
// emitted with the tree's back (or whole) record. Trees of one sprite size
// share a texture keyed by that size (not the canvas size: two tree sizes
// can rasterize to the same canvas and would ping-pong one texture every
// frame); it re-uploads only when the sun moves a bucket.
function emitTreeCast(renderer, sprite, part, sequence, frameCtx, records) {
    if (sprite?.id !== 'fantasy.tree' || part === 'front') return;
    const bounds = sprite.bounds || {};
    const width = finite(bounds.right) - finite(bounds.left);
    const height = -finite(bounds.top);
    const cast = frameStampCast(renderer, frameCtx);
    const baked = treeCast(width, height, cast);
    if (!baked) return;
    const source = baked.canvas;
    records.push({
        id: `ground:tree:${sprite.tileX},${sprite.tileY}`,
        stableKey: `ground:tree:${sprite.tileX},${sprite.tileY}`,
        textureKey: `tree-ground-cast:${baked.sizeKey}`,
        source,
        sourceWidth: source.width,
        sourceHeight: source.height,
        sx: 0,
        sy: 0,
        sw: source.width,
        sh: source.height,
        x: Math.round(sprite.x) + baked.offsetX,
        y: Math.round(sprite.y) + baked.offsetY,
        width: source.width,
        height: source.height,
        alpha: cast.alpha * TREE_CAST_ALPHA,
        material: materialClassId('default'),
        elevation: 0,
        occluder: 0,
        emissive: 0,
        sequence: sequence - 0.5,
        groundCast: true,
        textureRevision: baked.key,
        sourceKind: 'individual',
    });
}

// SD-1 — the sun's shade as ONE ground record: the world-locked shade field
// (ShadeField; RakingLight `frameShadeLayer`) over its own world rect, a texel
// per 2x1 field cell, in place of the per-building and per-tree sun trails
// (which then bake contact only, `stampCastFor`), so overlapping shadows
// never darken twice. It keeps the 2.9 over-water rule (`groundCast`) and
// uploads once per field build (`textureRevision`), never per pan.
function shadeFieldRecord(renderer) {
    const shade = castLightingFor(renderer?._lastAtmosphere).shade;
    const layer = shade ? frameShadeLayer() : null;
    if (!layer) return null;
    const { field, canvas } = layer;
    return finalizeSceneRecord({
        id: 'ground:shade',
        stableKey: 'ground:shade',
        textureKey: 'ground-shade-field',
        source: canvas,
        sourceWidth: canvas.width,
        sourceHeight: canvas.height,
        sx: 0,
        sy: 0,
        sw: canvas.width,
        sh: canvas.height,
        x: field.originX,
        y: field.originY,
        width: field.cols * field.cellW,
        height: field.rows * field.cellH,
        alpha: shade.alpha,
        material: materialClassId('default'),
        elevation: 0,
        occluder: 0,
        emissive: 0,
        sequence: -0.5,
        groundCast: true,
        // A world-px field (not V9 screenSpace): kept off the albedo page.
        pageable: false,
        textureRevision: layer.revision,
        sourceKind: 'individual',
    });
}

const SURFACE_PART_RANK = Object.freeze({ banked: 3, hearth: 3, bellows: 4, gate: 4, door: 4, banner: 5 });

function registerSurface(record, id, page, x, y, rank, supportH = 0, allowPageable = false) {
    record.surfacePage = true;
    record.surfaceKey = id;
    record.surfaceSource = page;
    record.supportH = finite(supportH);
    record.surfaceOffset = [x, y];
    record.sublayerRank = rank;
    const wholeSource = allowPageable && !record.sx && !record.sy
        && record.sw === record.sourceWidth && record.sh === record.sourceHeight;
    if (!wholeSource) record.pageable = false;
}

function buildingFrameContext(renderer, drawable, frameCtx) {
    const assets = renderer?.assets;
    const id = drawable?.entry?.id;
    if (!id) return null;
    const cache = frameCtx?.buildings;
    const cacheKey = drawable.building || id;
    if (cache) {
        const existing = cache.get(cacheKey);
        if (existing && existing.entry === drawable.entry && existing.id === id) return existing;
    }
    const individual = assets?.get?.(id);
    const dims = assets?.getDims?.(id) || (individual ? { w: individual.width, h: individual.height } : null);
    if (!dims) return null;
    const [ax, ay] = assets.getAnchor(id) || [dims.w / 2, dims.h];
    const atlasFrame = assets.getAtlasFrame?.(id);
    const atlasAlbedo = atlasFrame?.atlas ? assets.getAtlas?.(atlasFrame.atlas, 'albedo') : null;
    const frontier = Boolean(frameCtx ? frameCtx.frontier : renderer.gpuWorld?.frontierEnabled);
    const resolvedSurface = frontier ? resolveSurfacePage(assets, id, dims.w, dims.h) : null;
    const page = resolvedSurface?.page || null;
    const dx = resolvedSurface?.dx || 0;
    const dy = resolvedSurface?.dy || 0;
    const surfaceDepth = Boolean(resolvedSurface);
    const useAtlas = Boolean(!(frontier && id === 'building.harbor') && !surfaceDepth && renderer._gpuAtlasDecision?.building && atlasAlbedo && atlasFrame?.rect);
    const buildingType = drawable.building?.type || id.replace(/^building\./, '');
    const materialMeta = drawable.entry?.material || drawable.entry?.gpuMaterial || {};
    const materialName = materialMeta.class || drawable.entry?.materialClass || MATERIAL_BY_BUILDING[buildingType] || 'stone';
    const footprint = drawable.building ? landmarkFootprint(drawable.building) : null;
    const defaultSupportH = drawable.building && renderer.surfaceRegistry
        ? buildingCenterToWorld(drawable.building, null).y - buildingCenterToWorld(drawable.building, renderer.surfaceRegistry).y
        : 0;
    // V8 — landmark emission follows the work tier (isWorkingVisitor counts +
    // observed-tool recency), never idle, seated or passing bodies.
    const buildings = renderer?.buildingRenderer;
    const workTier = buildings?._workTierFor?.(drawable.building);
    const active = Boolean(workTier) && workTier !== 'dormant';
    const workOpen = buildings?.partGates?.isOpen?.(`work.${buildingType}`) ?? active;
    const rawEmissiveGate = buildings?._emissiveGateFor?.(drawable.building) ?? 1;
    const daytimeEmitter = isDaytimeHighEnergyBuilding(buildingType, workOpen, rawEmissiveGate);
    // Material/emissive are sampled with the albedo's UVs (see the GL fragment
    // shaders), so a channel source must share the albedo's geometry. When the
    // albedo comes from an atlas page the channels must be that page's channel
    // pages. A per-landmark source under the shared `<atlas>:channels` key
    // sampled the wrong pixels and triggered a full upload on every rebind.
    const resolved = useAtlas ? null : packedLandmarkChannels(renderer, id, { crop: true });
    const materialSource = (useAtlas
        ? assets.getAtlas?.(atlasFrame.atlas, 'material')
        : resolved?.material) || null;
    const emissiveSource = (useAtlas
        ? assets.getAtlas?.(atlasFrame.atlas, 'emissive')
        : resolved?.emissive) || null;
    const occluderSource = (useAtlas
        ? assets.getAtlas?.(atlasFrame.atlas, 'occluder')
        : resolved?.occluder) || null;
    const sidecarKey = useAtlas
        ? `${atlasFrame.atlas}:channels`
        : `${id}:material`;
    const assetEntry = assets.getEntry?.(id) || null;
    const surfaceCode = (assetEntry || drawable.entry)?.surfaceCode === true;
    const baseAlpenglowRow = assetEntry?.alpenglowRow || 0;
    const version = assets.assetVersion || '';
    const textureRevision = assets.assetVersion || null;
    const sidecarRevision = useAtlas && atlasFrame?.atlas
        ? atlasChannelRevision(assets, atlasFrame.atlas)
        : (resolved?.revision || `${version}:${id}`);
    const glassPatch = buildings?.glassPatchFor?.(drawable.building) || null;
    let glassMaterialRevision = null;
    if (glassPatch) {
        const glassMat = glassPatch.channels?.material || null;
        const glintMask = glassMat && surfaceCode && buildings.atmosphereState?.lightGrade?.windowGlint > 0
            ? roomGlintMask(buildings, drawable.building.type, glassPatch) : null;
        updateGlassMaterial(glassPatch, glintMask);
        glassMaterialRevision = glassPatch.glintMask ? `${version}:glass:${glassPatch.glintMask.key}` : null;
    }
    const roofPatch = buildings?.roofPatchFor?.(drawable.building) || null;
    const seasonalOverlay = buildings?.buildingSeasonalLayerFor?.(drawable.building) || null;
    const roofDrip = buildings?.roofDripFor?.(drawable.building) || null;
    const forgeWorkload = buildings?.forgeWorkloadSpriteFor?.(drawable.building) || null;
    let harborUnderside = null;
    if (frontier && buildingType === 'harbor' && assets.harborMirrorColumns) {
        let underside = sidecarFor(assets, id, 'underside');
        if (!underside && typeof Image !== 'undefined') {
            if (!renderer._harborUnderside) {
                renderer._harborUnderside = new Image();
                renderer._harborUnderside.src = new URL('../../../../assets/sprites/buildings/building.harbor/underside.png', import.meta.url).href;
            }
            underside = renderer._harborUnderside;
        }
        if (underside?.width === dims.w && underside?.height === dims.h && underside.complete !== false) {
            harborUnderside = underside;
        }
    }
    const ctx = {
        id,
        entry: drawable.entry,
        individual,
        dims,
        ax,
        ay,
        atlasFrame,
        atlasAlbedo,
        page,
        dx,
        dy,
        surfaceDepth,
        useAtlas,
        buildingType,
        material: materialClassId(materialName),
        footprint,
        frontCornerX: footprint ? Math.round(footprint.front.x) : undefined,
        footprintFrontY: footprint ? footprint.front.y : null,
        defaultSupportH,
        workOpen,
        emissiveGate: rawEmissiveGate,
        daytimeEmitter,
        materialSource,
        emissiveSource,
        occluderSource,
        sidecarKey,
        sidecarRevision,
        textureRevision,
        version,
        surfaceCode,
        baseAlpenglowRow,
        paletteRamp: buildingType === 'command' || (RAMP_LANDMARKS.has(buildingType) && lookStrength('nl1') > 0),
        elevation: finite(materialMeta.elevation, 0.82),
        emissive: materialSource
            ? (active ? finite(materialMeta.activeEmissive, 0.12) : finite(materialMeta.emissive, 0.03))
            : 0,
        occluder: finite(materialMeta.occluder, 0.86),
        landmarkId: GPU_LANDMARK_IDS[buildingType] || 0,
        sourceKind: useAtlas ? 'atlas' : 'individual',
        shaftReceiver: buildingType === 'archive' || buildingType === 'forge',
        harborMirrorColumns: buildingType === 'harbor' ? assets.harborMirrorColumns || null : null,
        harborUnderside,
        glassPatch,
        glassMaterialRevision,
        roofPatch,
        seasonalOverlay,
        roofDrip,
        forgeWorkload,
    };
    if (cache) cache.set(cacheKey, ctx);
    return ctx;
}

function emitBuildingRecords(renderer, drawable, sequence, frameCtx, records) {
    const bctx = buildingFrameContext(renderer, drawable, frameCtx);
    if (!bctx) return false;
    const { id, dims, ax, ay, atlasFrame, atlasAlbedo, useAtlas } = bctx;
    const col = drawable.kind === 'building-column' ? drawable.column : null;
    const split = drawable.kind === 'building-back' || drawable.kind === 'building-front';
    const horizon = split
        ? Math.max(1, Math.min(finite(drawable.horizonY, dims.h / 2), dims.h - 1))
        : null;
    const front = drawable.kind === 'building-front';
    let source;
    let sourceWidth;
    let sourceHeight;
    let sx;
    let sy;
    let sw;
    let sh;
    let textureKey;
    if (useAtlas) {
        source = atlasAlbedo;
        sourceWidth = atlasAlbedo.width;
        sourceHeight = atlasAlbedo.height;
        const rect = atlasSourceRect(atlasFrame.rect, { split, front, horizonY: horizon });
        sx = col ? rect.sx + col.sx : rect.sx;
        sy = rect.sy;
        sw = col ? Math.min(col.sw, Math.max(0, rect.sw - col.sx)) : rect.sw;
        sh = rect.sh;
        textureKey = atlasFrame.atlas;
    } else {
        source = bctx.individual;
        if (!source) return false;
        sourceWidth = dims.w;
        sourceHeight = dims.h;
        sx = col ? col.sx : 0;
        sy = split && front ? horizon : 0;
        sw = col ? col.sw : dims.w;
        sh = split ? (front ? dims.h - horizon : horizon) : dims.h;
        textureKey = id;
    }
    if (sw <= 0 || sh <= 0) return false;
    const supportH = drawable.supportH ?? bctx.defaultSupportH;
    const spriteLeft = Math.round(drawable.wx - ax);
    const spriteTop = Math.round(drawable.wy - ay);
    const recordId = col ? `${id}:column:${col.index}` : `${id}:${drawable.kind}`;
    const footY = bctx.footprintFrontY != null ? Math.round(bctx.footprintFrontY - supportH) : undefined;
    const record = opaqueRecord(frameCtx);
    record.id = recordId;
    record.stableKey = recordId;
    record.textureKey = textureKey;
    record.sidecarKey = bctx.sidecarKey;
    record.source = source;
    record.materialSource = bctx.materialSource;
    record.emissiveSource = bctx.emissiveSource;
    record.occluderSource = bctx.occluderSource;
    record.sourceWidth = sourceWidth;
    record.sourceHeight = sourceHeight;
    record.sx = sx;
    record.sy = sy;
    record.sw = sw;
    record.sh = sh;
    record.x = spriteLeft + (col ? col.sx : 0);
    record.y = Math.round(drawable.wy - ay + (split && front ? horizon : 0));
    record.width = col ? sw : (useAtlas ? sw : dims.w);
    record.height = sh;
    record.material = bctx.material;
    record.elevation = bctx.elevation;
    // Never bloom an entire albedo sprite. Without an authored packed
    // material map, local semantic lights still illuminate the landmark;
    // emissive bloom begins only when the companion identifies its pixels.
    record.emissive = bctx.emissive;
    record.emissiveGate = bctx.emissiveGate;
    record.daytimeEmitter = bctx.daytimeEmitter;
    // 3.5 pilot opt-in: Command's authored material pixels quantize
    // admitted local light to the palette ramp. Look `nl1` (a switch: a
    // ramp is on or off per building) extends it to RAMP_LANDMARKS. A
    // landmark outside them keeps today's additive response, so the ramp
    // cannot leak through a shared atlas batch.
    record.paletteRamp = bctx.paletteRamp;
    record.occluder = bctx.occluder;
    // V5 / V9 — the landmark's analytic receiver geometry (2.1): its
    // footprint's front corner; a pixel above the front edges is a wall
    // facing its side's face, one in front of them an apron lit as ground.
    // `surfaceCode` (2.3) says the occluder companion carries true height
    // in R and the authored face/height code in B, which override it.
    record.supportH = supportH;
    record.footY = footY;
    record.frontCornerX = bctx.frontCornerX;
    record.frontCornerY = footY;
    record.surfaceCode = bctx.surfaceCode;
    record.faceGrade = bctx.surfaceCode;
    record.goldenRim = bctx.surfaceCode;
    record.alpenglowRow = Math.max(0, bctx.baseAlpenglowRow - (front ? horizon : 0));
    record.landmarkId = bctx.landmarkId;
    record.textureRevision = bctx.textureRevision;
    record.sidecarRevision = bctx.sidecarRevision;
    record.sequence = sequence;
    record.sourceKind = bctx.sourceKind;

    const frontier = Boolean(frameCtx ? frameCtx.frontier : renderer.gpuWorld?.frontierEnabled);
    const register = frontier && bctx.surfaceDepth
        ? (layer, rank) => {
            const offsetX = bctx.dx + layer.x - spriteLeft - layer.sx;
            const offsetY = bctx.dy + layer.y - spriteTop - layer.sy;
            registerSurface(layer, id, bctx.page, offsetX, offsetY, rank, supportH);
        }
        : null;
    emitBuildingShadow(renderer, drawable, sequence, frameCtx, records);
    records.push(record);
    const glass = bctx.glassPatch
        ? glassPatchRecord(frameCtx, bctx, record, spriteLeft, col, split ? horizon : null, front)
        : null;
    if (glass) records.push(glass);
    const roofStart = records.length;
    if (bctx.roofPatch || bctx.seasonalOverlay || bctx.roofDrip) {
        emitRoofWeatherRecords(frameCtx, bctx, record, spriteLeft, col, split ? horizon : null, front, sequence, records);
    }
    const roofEnd = records.length;
    const partsStart = roofEnd;
    emitBuildingPartRecords(frameCtx, renderer, drawable, record, sequence, records);
    const partsEnd = records.length;
    const forgeOverlay = bctx.forgeWorkload && drawable.kind !== 'building-back'
        ? forgeWorkloadRecord(frameCtx, bctx.forgeWorkload, record, spriteLeft, col, split ? horizon : null, front, sequence)
        : null;
    if (forgeOverlay) records.push(forgeOverlay);
    if (frontier) {
        if (register) {
            register(record, drawable.sublayerRank ?? 0);
            if (glass) register(glass, 1);
            for (let index = roofStart; index < roofEnd; index++) register(records[index], 2 + (index - roofStart));
            for (let index = partsStart; index < partsEnd; index++) {
                const layer = records[index];
                const name = layer.id.slice(layer.id.lastIndexOf(':') + 1);
                register(layer, SURFACE_PART_RANK[name] ?? 5);
            }
            if (forgeOverlay) register(forgeOverlay, 6);
        }
        if (bctx.buildingType === 'forge' && bctx.workOpen && !front && (!col || col.index === 0)) {
            const anchors = getBuildingVisual('forge').effectAnchors;
            const points = [anchors.hearth, anchors.chimney];
            const assets = renderer?.assets;
            record.windEmitters = points.map(([x, y], i) => ({
                worldX: spriteLeft + x, worldY: spriteTop + y, height: assets?.forgeWindHeights?.[i] || 0,
                hearth: true, strength: 0.65, mistStrength: 0.2, dirY: -0.25,
            }));
        }
        record.shaftReceiver = bctx.shaftReceiver;
        if (bctx.harborMirrorColumns) {
            record.mirrorSource = true;
            record.mirrorColumns = bctx.harborMirrorColumns;
            if (bctx.harborUnderside) {
                record.mirrorProxy = { ...record, mirrorOnly: true, source: bctx.harborUnderside, textureKey: id + ':underside',
                    sourceWidth: dims.w, sourceHeight: dims.h, sx: col?.sx || 0, sy: front ? horizon : 0 };
            }
        }
    }
    return true;
}

// 6.1 / 6.2 — one small record per drawn manifest layer (static overlay such
// as the Pharos lamp or the Portal's vortex, active frame-strip part,
// door or cycled emitter), right after its building record (and its glass
// patch): the same painter depth and split half (stampPainterDepth gives
// every record of the drawable its sortY), the frame
// BuildingSprite.partDrawsFor picks for the Canvas blit, and channel strips
// cropped from the base's own sidecars so the part shades exactly like the
// texels it replaces (an overlay emits its own authored albedo instead). A
// gated-off restIsBase part emits nothing. A `fixture` layer (the Pharos
// lamp and lens, M22) emits through no occupancy gate.
function emitBuildingPartRecords(frameCtx, renderer, drawable, base, sequence, records) {
    const buildings = renderer?.buildingRenderer;
    if (!buildings?.partDrawsFor || !drawable?.entry?.layers) return;
    const col = drawable.kind === 'building-column' ? drawable.column : null;
    const split = col
        ? 'column'
        : drawable.kind === 'building-back'
            ? 'back'
            : drawable.kind === 'building-front' ? 'front' : 'whole';
    const scratch = renderer._gpuPartDrawScratch || (renderer._gpuPartDrawScratch = []);
    const draws = buildings.partDrawsFor(drawable.entry, drawable.building, drawable.wx, drawable.wy,
        split, drawable.horizonY ?? null, scratch, col);
    if (!draws.length) return;
    for (let index = 0; index < draws.length; index++) {
        const d = draws[index];
        const channels = buildings.partChannelsFor?.(drawable.entry, d) || null;
        const id = `${base.id}:part:${d.name}`;
        const rawPartGate = d.emissiveGate ?? (d.fixture ? 1 : base.emissiveGate);
        const partDaytimeEmitter = Boolean(base.daytimeEmitter && !d.ember && rawPartGate > 0.01);
        const part = opaqueRecord(frameCtx);
        part.id = id;
        part.stableKey = id;
        part.textureKey = d.textureKey;
        part.sidecarKey = `${d.textureKey}:channels`;
        part.source = d.image;
        part.materialSource = channels?.material || null;
        part.emissiveSource = channels?.emissive || null;
        part.occluderSource = channels?.occluder || null;
        part.sourceWidth = d.image.width;
        part.sourceHeight = d.image.height;
        part.sx = d.sx;
        part.sy = d.sy;
        part.sw = d.sw;
        part.sh = d.sh;
        part.x = d.x;
        part.y = d.y;
        part.width = d.sw;
        part.height = d.sh;
        part.material = d.materialClass ? materialClassId(d.materialClass) : base.material;
        part.elevation = base.elevation;
        part.emissive = channels?.material ? base.emissive : 0;
        // VQ-8 — a part with its own gate (the banked ember floor) keeps it.
        part.emissiveGate = rawPartGate;
        part.daytimeEmitter = partDaytimeEmitter;
        part.paletteRamp = base.paletteRamp;
        part.occluder = base.occluder;
        part.landmarkId = base.landmarkId;
        part.textureRevision = d.textureRevision || d.textureKey;
        part.sidecarRevision = channels?.key || d.textureKey;
        part.sequence = sequence + (index + 2) / 1000;
        part.sourceKind = 'individual';
        records.push(part);
    }
}

// Forge anvil billets and result shelf tiles as a depth-sorted GPU record so
// foreground villagers always paint over them on WebGL2 and WebGPU.
function forgeWorkloadRecord(frameCtx, layer, record, spriteLeft, col, horizon, front, sequence) {
    let cx0 = 0;
    let cw = layer.w;
    if (col) {
        const start = Math.max(0, col.sx - layer.left);
        const end = Math.min(layer.w, col.sx + col.sw - layer.left);
        if (end <= start) return null;
        cx0 = start;
        cw = end - start;
    }
    let sy = 0;
    let sh = layer.h;
    if (horizon != null) {
        const cut = Math.max(0, Math.min(layer.h, horizon - layer.top));
        if (front) sy = cut;
        sh = front ? layer.h - cut : cut;
        if (sh <= 0) return null;
    }
    const spriteTop = record.y - (horizon != null && front ? horizon : 0);
    const overlay = opaqueRecord(frameCtx);
    overlay.id = `${record.id}:forge-workload`;
    overlay.stableKey = `${record.stableKey}:forge-workload`;
    overlay.textureKey = 'building.forge:workload';
    overlay.sidecarKey = '';
    overlay.source = layer.canvas;
    overlay.materialSource = null;
    overlay.emissiveSource = null;
    overlay.occluderSource = null;
    overlay.surfaceCode = false;
    overlay.faceGrade = false;
    overlay.goldenRim = false;
    overlay.alpenglowRow = 0;
    overlay.sourceWidth = layer.w;
    overlay.sourceHeight = layer.h;
    overlay.sx = cx0;
    overlay.sy = sy;
    overlay.sw = cw;
    overlay.sh = sh;
    overlay.x = spriteLeft + layer.left + cx0;
    overlay.y = spriteTop + layer.top + sy;
    overlay.width = cw;
    overlay.height = sh;
    overlay.material = record.material;
    overlay.elevation = record.elevation;
    overlay.emissive = 0;
    overlay.emissiveGate = record.emissiveGate;
    overlay.daytimeEmitter = record.daytimeEmitter;
    overlay.paletteRamp = record.paletteRamp;
    overlay.occluder = record.occluder;
    overlay.supportH = record.supportH;
    overlay.footY = record.footY;
    overlay.frontCornerX = record.frontCornerX;
    overlay.frontCornerY = record.frontCornerY;
    overlay.landmarkId = record.landmarkId;
    overlay.textureRevision = layer.key;
    overlay.sidecarRevision = null;
    overlay.sequence = sequence + 0.05;
    overlay.sourceKind = 'individual';
    return overlay;
}

// 6.3 — the landmark's unlit panes (BuildingSprite.glassPatchFor, RoomGlass):
// each dark room's own unlit albedo drawn on the same texels right after the
// landmark, with no emissive channel, so an unoccupied room — and every pane
// by day (M15) — shows unlit slate glass instead of the lit sidecar.
// Material B is reserved on landmarks. Only the glass crop writes pane eligibility there.
function updateGlassMaterial(patch, mask) {
    const image = mask?.map.materialPixels;
    if (!image || patch.glintMask === mask) return;
    for (let i = 0; i < mask.data.length; i++) image.data[i * 4 + 2] = mask.data[i] ? 255 : 0;
    patch.channels.material.getContext('2d').putImageData(image, 0, 0);
    patch.glintMask = mask;
}

function glassPatchRecord(frameCtx, bctx, record, spriteLeft, col, horizon, front) {
    const patch = bctx.glassPatch;
    let cx0 = 0;
    let cw = patch.w;
    if (col) {
        const start = Math.max(0, col.sx - patch.left);
        const end = Math.min(patch.w, col.sx + col.sw - patch.left);
        if (end <= start) return null;
        cx0 = start;
        cw = end - start;
    }
    let sy = 0;
    let sh = patch.h;
    if (horizon != null) {
        const cut = Math.max(0, Math.min(patch.h, horizon - patch.top));
        if (front) sy = cut;
        sh = front ? patch.h - cut : cut;
        if (sh <= 0) return null;
    }
    const spriteTop = record.y - (horizon != null && front ? horizon : 0);
    const { id, version } = bctx;
    const glass = opaqueRecord(frameCtx);
    glass.id = `${record.id}:glass`;
    glass.stableKey = `${record.stableKey}:glass`;
    glass.textureKey = `${id}:glass`;
    glass.sidecarKey = `${id}:glass`;
    glass.source = patch.canvas;
    glass.materialSource = patch.channels?.material || null;
    glass.emissiveSource = null;
    glass.occluderSource = patch.channels?.occluder || null;
    glass.sourceWidth = patch.w;
    glass.sourceHeight = patch.h;
    glass.sx = cx0;
    glass.sy = sy;
    glass.sw = cw;
    glass.sh = sh;
    glass.x = spriteLeft + patch.left + cx0;
    glass.y = spriteTop + patch.top + sy;
    glass.width = cw;
    glass.height = sh;
    glass.material = record.material;
    glass.elevation = record.elevation;
    glass.emissive = 0;
    glass.emissiveGate = 0;
    glass.daytimeEmitter = record.daytimeEmitter;
    glass.paletteRamp = record.paletteRamp;
    glass.occluder = record.occluder;
    glass.supportH = record.supportH;
    glass.footY = record.footY;
    glass.frontCornerX = record.frontCornerX;
    glass.frontCornerY = record.frontCornerY;
    glass.surfaceCode = record.surfaceCode;
    glass.faceGrade = record.faceGrade;
    glass.goldenRim = false;
    glass.alpenglowRow = Math.max(0, record.alpenglowRow - Math.max(0, patch.top - (front ? horizon : 0)));
    glass.landmarkId = record.landmarkId;
    glass.textureRevision = `${version}:${patch.revision}`;
    glass.sidecarRevision = `${version}:glass`;
    glass.materialRevision = bctx.glassMaterialRevision;
    glass.sequence = record.sequence;
    glass.sourceKind = 'individual';
    return glass;
}

// 5.2 roofs / 6.6 — the roof weather (BuildingSprite.roofPatchFor /
// roofDripFor, RoofWeather): the snow / wet-course patch on the landmark's
// own roof texels, with the roof's own material and surface-code crops so it
// shades exactly like the slate under it (roofs stay unlit by lamps, 2.3),
// then the eave-drip strip frame while it rains. Both after the glass patch
// and before the parts, so doors, banners and pennants stay on top. Clear,
// dry weather emits nothing but the EN-6 low-sun glint run.
function emitRoofWeatherRecords(frameCtx, bctx, record, spriteLeft, col, horizon, front, sequence, records) {
    const spriteTop = record.y - (horizon != null && front ? horizon : 0);
    const { id, version, roofPatch, seasonalOverlay, roofDrip } = bctx;
    const emitLayer = (source, suffix, channels, revision, order, materialOverride = null, textureKeyOverride = null) => {
        let cx0 = 0;
        let cw = source.w;
        if (col) {
            const start = Math.max(0, col.sx - source.left);
            const end = Math.min(source.w, col.sx + col.sw - source.left);
            if (end <= start) return;
            cx0 = start;
            cw = end - start;
        }
        let sy = 0;
        let sh = source.h;
        if (horizon != null) {
            const cut = Math.max(0, Math.min(source.h, horizon - source.top));
            if (front) sy = cut;
            sh = front ? source.h - cut : cut;
            if (sh <= 0) return;
        }
        const layer = opaqueRecord(frameCtx);
        layer.id = `${record.id}:${suffix}`;
        layer.stableKey = `${record.stableKey}:${suffix}`;
        layer.textureKey = textureKeyOverride || `${id}:${suffix}`;
        layer.sidecarKey = `${id}:${suffix}`;
        layer.source = source.canvas;
        layer.materialSource = channels?.material || null;
        layer.emissiveSource = null;
        layer.occluderSource = channels?.occluder || null;
        layer.sourceWidth = source.canvas.naturalWidth || source.canvas.width;
        layer.sourceHeight = source.canvas.naturalHeight || source.canvas.height;
        layer.sx = (source.sx || 0) + cx0;
        layer.sy = sy;
        layer.sw = cw;
        layer.sh = sh;
        layer.x = spriteLeft + source.left + cx0;
        layer.y = spriteTop + source.top + sy;
        layer.width = cw;
        layer.height = sh;
        layer.material = materialOverride ?? record.material;
        layer.elevation = record.elevation;
        layer.emissive = 0;
        layer.emissiveGate = record.emissiveGate;
        layer.daytimeEmitter = record.daytimeEmitter;
        layer.paletteRamp = record.paletteRamp;
        layer.occluder = record.occluder;
        layer.supportH = record.supportH;
        layer.footY = record.footY;
        layer.frontCornerX = record.frontCornerX;
        layer.frontCornerY = record.frontCornerY;
        layer.surfaceCode = record.surfaceCode;
        layer.faceGrade = record.faceGrade;
        layer.goldenRim = false;
        layer.alpenglowRow = Math.max(0, record.alpenglowRow - Math.max(0, source.top - (front ? horizon : 0)));
        layer.landmarkId = record.landmarkId;
        layer.textureRevision = `${version}:${revision}`;
        layer.sidecarRevision = `${version}:${suffix}`;
        layer.sequence = sequence + order / 1000;
        layer.sourceKind = 'individual';
        records.push(layer);
    };
    if (roofPatch) emitLayer(roofPatch, 'roof', roofPatch.channels, roofPatch.revision, 1);
    if (seasonalOverlay) {
        emitLayer(
            seasonalOverlay,
            'seasonal',
            null,
            seasonalOverlay.revision,
            1.25,
            materialClassId(seasonalOverlay.materialClass || 'stone'),
            `${id}:${seasonalOverlay.revision}`,
        );
    }
    if (roofDrip) emitLayer(roofDrip, 'roof-drip', null, 'drip', 1.5);
}

// Cache the immutable asset/material/atlas/geometry portion of a static prop
// part per sprite and asset/cache revision; dynamic per-frame values (painter
// depth, sequence, emitter gate, seat relation, cast shadow, surface
// registration) compose at emission in `emitPropRecords`.
function propPartDescriptor(renderer, sprite, drawable, part, column, cached) {
    const assets = renderer?.assets;
    const propId = sprite.id || '';
    const cachedW = cached.canvas.width;
    const cachedH = cached.canvas.height;
    const assetVersion = assets?.assetVersion || 0;
    const loadGeneration = assets?._loadGeneration ?? 0;
    const derivedArtGeneration = assets?.derivedArtGeneration ?? 0;
    const atlasProp = Boolean(renderer?._gpuAtlasDecision?.prop);
    const cacheRevision = sprite._gpuCacheRevision || 0;
    const bounds = sprite.bounds;
    const supportH = sprite.supportH ?? 0;
    let byPart = _propDescriptorCache.get(sprite);
    if (!byPart) {
        byPart = new Map();
        _propDescriptorCache.set(sprite, byPart);
    }
    const partKey = column
        ? (typeof column.index === 'number' ? column.index : column)
        : part;
    let desc = byPart.get(partKey);
    let hit = Boolean(
        desc
        && desc.assets === assets
        && desc.assetVersion === assetVersion
        && desc.loadGeneration === loadGeneration
        && desc.derivedArtGeneration === derivedArtGeneration
        && desc.atlasProp === atlasProp
        && desc.cacheCanvas === cached.canvas
        && desc.cacheX === cached.x
        && desc.cacheY === cached.y
        && desc.cacheW === cachedW
        && desc.cacheH === cachedH
        && desc.cacheTextureKey === cached.textureKey
        && desc.cacheMaterial === cached.material
        && desc.cacheOccluder === cached.occluder
        && desc.cacheEmissive === cached.emissive
        && desc.cacheRevision === cacheRevision
        && desc.propId === propId
        && desc.tileX === sprite.tileX
        && desc.tileY === sprite.tileY
        && desc.spriteX === sprite.x
        && desc.spriteY === sprite.y
        && desc.splitForOcclusion === sprite.splitForOcclusion
        && desc.splitY === bounds?.splitY
        && desc.boundsTop === bounds?.top
        && desc.boundsBottom === bounds?.bottom
        && desc.materialClass === sprite.materialClass
        && desc.supportH === supportH
        && desc.drawableStableKey === drawable.stableKey
        && (!column || (desc.columnLeft === column.left && desc.columnRight === column.right && desc.columnIndex === column.index)),
    );
    if (hit && desc.isPilot) {
        const atlasAlbedo = desc.atlasName ? assets?.getAtlas?.(desc.atlasName, 'albedo') : null;
        hit = !desc.pendingChannels && desc.atlasAlbedo === atlasAlbedo;
        // Atlas metadata and its channel images can arrive in separate tasks.
        if (hit && atlasProp && !desc.atlasName && assets?.getAtlasFrame?.(propId)?.atlas) hit = false;
        if (hit && desc.sourceKind === 'atlas') {
            hit = desc.materialSource === (assets.getAtlas(desc.atlasName, 'material') || null)
                && desc.emissiveSource === (assets.getAtlas(desc.atlasName, 'emissive') || null);
        }
    }
    if (hit) return desc;

    let destX = cached.x;
    let destY = cached.y;
    let destW = cachedW;
    let destH = cachedH;
    let splitLocalY = 0;
    const split = Boolean(sprite.splitForOcclusion && (part === 'back' || part === 'front'));
    if (split) {
        const splitWorldY = sprite.y + finite(bounds?.splitY, -18);
        splitLocalY = Math.max(1, Math.min(cachedH - 1, Math.round(splitWorldY - cached.y)));
        if (part === 'back') destH = splitLocalY;
        else {
            destY += splitLocalY;
            destH = cachedH - splitLocalY;
        }
    }
    // A depth column is a vertical slice of the same cached image.
    const columnSpan = column ? sprite.columnSourceSpan(column, cached) : null;
    if (columnSpan && columnSpan.sw <= 0) {
        desc = {
            empty: true,
            assets, assetVersion, loadGeneration, derivedArtGeneration, atlasProp,
            cacheCanvas: cached.canvas, cacheX: cached.x, cacheY: cached.y, cacheW: cachedW, cacheH: cachedH,
            cacheTextureKey: cached.textureKey, cacheMaterial: cached.material, cacheOccluder: cached.occluder, cacheEmissive: cached.emissive,
            cacheRevision, propId, tileX: sprite.tileX, tileY: sprite.tileY, spriteX: sprite.x, spriteY: sprite.y,
            splitForOcclusion: sprite.splitForOcclusion, splitY: bounds?.splitY, boundsTop: bounds?.top, boundsBottom: bounds?.bottom,
            materialClass: sprite.materialClass, supportH, drawableStableKey: drawable.stableKey,
            columnLeft: column.left, columnRight: column.right, columnIndex: column.index,
            isPilot: false, pendingChannels: false, atlasName: null, atlasAlbedo: null,
        };
        byPart.set(partKey, desc);
        return desc;
    }
    if (columnSpan) {
        destX += columnSpan.sx;
        destW = columnSpan.sw;
    }
    const isPilot = PILOT_PROP_ID_SET.has(propId);
    const atlasFrame = isPilot ? assets?.getAtlasFrame?.(propId) : null;
    const atlasName = atlasFrame?.atlas || null;
    const atlasAlbedo = atlasName ? assets?.getAtlas?.(atlasName, 'albedo') : null;
    const useAtlas = Boolean(isPilot && atlasProp && atlasAlbedo && atlasFrame?.rect);
    let source = cached.canvas;
    let sourceWidth = cachedW;
    let sourceHeight = cachedH;
    let sx = 0;
    let sy = 0;
    let sw = cachedW;
    let sh = cachedH;
    let textureKey = cached.textureKey || `prop-cache:${propId || 'procedural'}:${sprite.tileX},${sprite.tileY}`;
    let sourceKind = 'individual';
    if (useAtlas) {
        source = atlasAlbedo;
        sourceWidth = atlasAlbedo.width;
        sourceHeight = atlasAlbedo.height;
        const native = atlasSourceRect(atlasFrame.rect);
        sx = native.sx;
        sy = native.sy;
        sw = native.sw;
        sh = native.sh;
        textureKey = atlasName;
        sourceKind = 'atlas';
        if (split) {
            const splitSrc = Math.max(1, Math.min(native.sh - 1, Math.round(splitLocalY * native.sh / cachedH)));
            if (part === 'back') sh = splitSrc;
            else {
                sy += splitSrc;
                sh = native.sh - splitSrc;
            }
        }
        if (columnSpan) {
            const scale = native.sw / cachedW;
            sx += Math.round(columnSpan.sx * scale);
            sw = Math.max(1, Math.round(columnSpan.sw * scale));
        }
    } else {
        if (split) {
            if (part === 'back') sh = splitLocalY;
            else {
                sy = splitLocalY;
                sh = cachedH - splitLocalY;
            }
        }
        if (columnSpan) {
            sx = columnSpan.sx;
            sw = columnSpan.sw;
        }
    }
    // Same UV-space rule as landmarks: an atlas albedo takes the atlas channel
    // pages, never a per-prop sidecar.
    const resolved = isPilot && !useAtlas
        ? assets?.resolveMaterialChannels?.(propId, null, {
            crop: true,
            kind: 'prop',
            onScreen: true,
        })
        : null;
    const authoredClass = isPilot && (useAtlas || (resolved && resolved.origin !== 'fallback'))
        ? assets.getMaterialMetadata?.(propId)?.materialClass
        : null;
    const materialName = sprite.materialClass || authoredClass || materialForProp(sprite);
    const elevated = Math.max(0, finite(bounds?.bottom) - finite(bounds?.top));
    const ownMaterial = !useAtlas && cached.material;
    const materialSource = (useAtlas
        ? assets?.getAtlas?.(atlasName, 'material')
        : (ownMaterial || (resolved?.origin !== 'fallback' && resolved?.material))) || null;
    const emissiveSource = (useAtlas
        ? assets?.getAtlas?.(atlasName, 'emissive')
        : (resolved?.origin !== 'fallback' && resolved?.emissive)) || null;
    // A procedural prop's own channels, painted beside its cached albedo
    // (StaticPropSprite `channels`): an occluder canvas is a 2.3 surface
    // channel (the village wall), an emissive canvas its lit glass.
    const ownOccluder = useAtlas ? null : cached.occluder || null;
    const ownEmissive = useAtlas || emissiveSource ? null : cached.emissive || null;
    const ownChannels = Boolean(ownOccluder || ownEmissive || ownMaterial);
    const row = assets?.getEntry?.(propId)?.alpenglowRow || 0;
    // The windmill's cache pads the top of the PNG. Keep its record-local y
    // in sprite pixels so loc6.y holds the manifest row verbatim.
    if (row && !useAtlas) {
        const spriteTop = Math.round(sprite.y) - assets.getAnchor(propId)[1];
        const pad = Math.max(0, Math.min(sh - 1, spriteTop - destY));
        sy += pad;
        sh -= pad;
        destY += pad;
        destH -= pad;
    }
    const coordTag = propId ? '' : `${sprite.tileX},${sprite.tileY}`;
    desc = {
        empty: false,
        assets, assetVersion, loadGeneration, derivedArtGeneration, atlasProp,
        cacheCanvas: cached.canvas, cacheX: cached.x, cacheY: cached.y, cacheW: cachedW, cacheH: cachedH,
        cacheTextureKey: cached.textureKey, cacheMaterial: cached.material, cacheOccluder: cached.occluder, cacheEmissive: cached.emissive,
        cacheRevision, propId, tileX: sprite.tileX, tileY: sprite.tileY, spriteX: sprite.x, spriteY: sprite.y,
        splitForOcclusion: sprite.splitForOcclusion, splitY: bounds?.splitY, boundsTop: bounds?.top, boundsBottom: bounds?.bottom,
        materialClass: sprite.materialClass, supportH, drawableStableKey: drawable.stableKey,
        columnLeft: column?.left, columnRight: column?.right, columnIndex: column?.index,
        isPilot,
        pendingChannels: Boolean(isPilot && !useAtlas && (!resolved?.ready || resolved.origin === 'fallback')),
        atlasName,
        atlasAlbedo,
        isTree: propId === 'fantasy.tree' && part !== 'front',
        isForgeOpenFront: propId === 'forge-open-front',
        id: `prop:${propId || coordTag}:${part}${column ? `:${column.index}` : ''}`,
        stableKey: drawable.stableKey || propId || coordTag,
        textureKey,
        sidecarKey: ownChannels ? `${textureKey}:own` : materialSource
            ? (useAtlas && atlasName ? `${atlasName}:channels` : `${propId}:channels`)
            : '',
        source,
        materialSource,
        emissiveSource: emissiveSource || ownEmissive,
        occluderSource: ownOccluder,
        surfaceCode: Boolean(ownOccluder),
        alpenglowRow: row,
        sourceWidth,
        sourceHeight,
        sx,
        sy,
        sw,
        sh,
        x: destX,
        y: destY,
        width: destW,
        height: destH,
        footY: Math.round(finite(sprite.y)),
        sunSelf: shadeSelfProp(propId),
        material: materialClassId(materialName),
        elevation: materialName === 'foliage' ? 0.64 : elevated > 70 ? 0.58 : 0.34,
        emissive: emissiveSource || ownEmissive ? 0 : (materialName === 'fire' ? 0.35 : 0),
        occluder: elevated > 36 ? 0.58 : 0.2,
        textureRevision: useAtlas ? assetVersion : cacheRevision,
        sidecarRevision: useAtlas && atlasName
            ? atlasChannelRevision(assets, atlasName)
            : (resolved?.revision || (ownChannels ? `own:${cacheRevision}` : null)),
        sourceKind,
    };
    byPart.set(partKey, desc);
    return desc;
}

// A prop's cached image: its own padded cache canvas, or for a tree the shared
// lean frame of the moment (FoliageRenderer), whose `textureKey`
// (`tree:${sprite}|${variant}|${season}|${frame}`) is shared by every tree
// showing that frame, so no texture exists per tree (plan 0.7).
function emitPropRecords(renderer, drawable, sequence, frameCtx, records) {
    const sprite = drawable?.payload?.sprite || drawable?.sprite;
    if (sprite?.terraceFrame) {
        const frame = sprite.terraceFrame();
        if (!frame) return false;
        const rec = { ...frame, id: `${sprite.id}:${sprite.tileX},${sprite.tileY}`, textureKey: sprite.id,
            sourceWidth: frame.source.width, sourceHeight: frame.source.height, supportH: sprite.surfaceBaseH ?? sprite.supportH,
            sublayerRank: 1, surfaceCode: true, pageable: false,
            materialSource: sidecarFor(renderer.assets, sprite.id), occluderSource: sidecarFor(renderer.assets, sprite.id, 'occluder'),
            material: materialClassId(sprite.materialClass), footY: sprite.y, sequence };
        const frontier = Boolean(frameCtx ? frameCtx.frontier : renderer.gpuWorld?.frontierEnabled);
        const terraceSurf = frontier ? resolveSurfacePage(renderer?.assets, sprite.id, rec.sourceWidth, rec.sourceHeight) : null;
        if (terraceSurf) registerSurface(rec, sprite.id, terraceSurf.page, terraceSurf.dx, terraceSurf.dy, 1, rec.supportH);
        records.push(rec);
        return false;
    }
    if (!sprite?._getCachedCanvas) return false;
    const cached = sprite._getCachedCanvas(renderer?.camera?.zoom || 1);
    if (!cached?.canvas) return false;
    const part = drawable?.payload?.part || 'whole';
    const column = part === 'column' ? drawable?.payload?.column : null;
    const desc = propPartDescriptor(renderer, sprite, drawable, part, column, cached);
    if (!desc || desc.empty) return false;
    if (desc.isTree) emitTreeCast(renderer, sprite, part, sequence, frameCtx, records);
    const record = opaqueRecord(frameCtx);
    record.id = desc.id;
    record.stableKey = desc.stableKey;
    record.textureKey = desc.textureKey;
    record.sidecarKey = desc.sidecarKey;
    record.source = desc.source;
    record.materialSource = desc.materialSource;
    record.emissiveSource = desc.emissiveSource;
    record.occluderSource = desc.occluderSource;
    record.surfaceCode = desc.surfaceCode;
    record.alpenglowRow = desc.alpenglowRow;
    record.sourceWidth = desc.sourceWidth;
    record.sourceHeight = desc.sourceHeight;
    record.sx = desc.sx;
    record.sy = desc.sy;
    record.sw = desc.sw;
    record.sh = desc.sh;
    record.x = desc.x;
    record.y = desc.y;
    record.width = desc.width;
    record.height = desc.height;
    // V5 — a prop (split halves and columns alike) receives light at its
    // own ground line, not its painter sort.
    record.supportH = desc.supportH;
    record.footY = desc.footY;
    // SD-2 — a prop the shade field holds as a mass of its own.
    record.sunSelf = desc.sunSelf;
    record.material = desc.material;
    record.elevation = desc.elevation;
    record.emissive = desc.emissive;
    record.emissiveGate = typeof sprite.emitterGate === 'function' ? sprite.emitterGate() : 1;
    record.occluder = desc.occluder;
    record.textureRevision = desc.textureRevision;
    record.sidecarRevision = desc.sidecarRevision;
    record.sequence = sequence;
    record.sourceKind = desc.sourceKind;

    const parentId = sprite.wallSurfaceId || drawable.buildingId || drawable.payload?.buildingId;
    const crop = drawable.surfaceCrop || drawable.payload?.surfaceCrop;
    const frontier = Boolean(frameCtx ? frameCtx.frontier : renderer.gpuWorld?.frontierEnabled);
    if (frontier && (sprite.wallSurfaceId || parentId === 'building.forge' || crop || desc.isForgeOpenFront)) {
        const assets = renderer?.assets;
        const id = parentId || 'building.forge';
        const surface = surfaceFor(assets, id);
        const page = surface?.source ?? surface;
        const parent = frameCtx ? frameCtx.getBuildingById(id)
            : renderer.buildingRenderer?.buildings?.find(building => 'building.' + building.type === id);
        if (page?.width && page.complete !== false && (parent || crop)) {
            const centre = parent && buildingCenterToWorld(parent);
            const anchor = assets?.getAnchor?.(id);
            const x = centre && anchor
                ? cached.x - Math.round(centre.x - anchor[0])
                : (crop?.x ?? crop?.sx ?? crop?.[0]) - record.sx;
            const y = centre && anchor
                ? cached.y - Math.round(centre.y - anchor[1])
                : (crop?.y ?? crop?.sy ?? crop?.[1]) - record.sy;
            if (Number.isFinite(x) && Number.isFinite(y)) {
                registerSurface(record, id, page, x + (surface.offsetX || 0), y + (surface.offsetY || 0), 7, record.supportH);
            }
        }
    }
    if (frontier && !record.surfacePage && record.sourceKind !== 'atlas') {
        const assets = renderer?.assets;
        // Attach a tree's own surface-v1 page across both steady (`|0`) and
        // wind-sway (`|±1`/`±2`) frames so gusts never flicker sun/AO relief on
        // and off. Winter sheets resolve their dedicated pages first: a `.bare`
        // deciduous sheet only ever takes its own `.bare.surface.png` (a leafy
        // crown page would paint canopy normals over open twig gaps), while a
        // `.snow` conifer or world ash falls back to its leafy page (the same
        // silhouette under the snow caps) only while its `.snow` page is absent
        // or still loading.
        let surfaceId = propSurfaceAssetId(sprite, cached);
        let resolved = surfaceId ? resolveSurfacePage(assets, surfaceId) : null;
        if (!resolved && surfaceId && surfaceId.endsWith('.snow')) {
            surfaceId = surfaceId.slice(0, -5);
            resolved = resolveSurfacePage(assets, surfaceId);
        }
        if (resolved) {
            let offsetX = resolved.dx;
            let offsetY = resolved.dy;
            if (sprite.parapetOrigin) {
                offsetX += cached.x - sprite.parapetOrigin.x;
                offsetY += cached.y - (sprite.parapetOrigin.y - (sprite.supportH || 0));
            } else if (sprite.id === 'fantasy.tree' && cached.canvas.width > resolved.page.width) {
                offsetX -= Math.round((cached.canvas.width - resolved.page.width) / 2);
            } else if (cached.canvas.width !== resolved.page.width || cached.canvas.height !== resolved.page.height) {
                const anchor = assets?.getAnchor?.(surfaceId);
                if (anchor) {
                    const bx = Number.isFinite(sprite.bounds?.left) ? finite(sprite.x) + sprite.bounds.left : null;
                    const by = Number.isFinite(sprite.bounds?.top) ? finite(sprite.y) + sprite.bounds.top : null;
                    const fracX = bx !== null ? bx - Math.floor(bx) : 0;
                    const fracY = by !== null ? by - Math.floor(by) : 0;
                    offsetX += cached.x - Math.round(Math.round(finite(sprite.x) - anchor[0]) - fracX);
                    offsetY += cached.y - Math.round(Math.round(finite(sprite.y) - anchor[1]) - fracY);
                }
            }
            // A sprite whose cached frame lays moving parts over its static
            // page (the windmill's sails) answers a masked page of its own.
            let surfacePage = resolved.page;
            let surfaceKey = surfaceId;
            if (typeof sprite.surfacePageFor === 'function') {
                const masked = sprite.surfacePageFor(resolved.page, resolved.dx, resolved.dy, cached);
                if (masked?.page) {
                    surfacePage = masked.page;
                    surfaceKey = masked.key || surfaceId;
                }
            }
            // Keep whole-source trees on the albedo page so hundreds of standing
            // canopies never evict the individual GPU texture cache (sampleSurfaceV1
            // subtracts v_texelRect.xy when batch.albedoPaged != 0).
            registerSurface(record, surfaceKey, surfacePage, offsetX, offsetY, 0, record.supportH || 0, sprite.id === 'fantasy.tree');
        }
    }
    records.push(record);
    return true;
}

function emitAgentRecords(drawable, sequence, records) {
    const sprite = drawable?.payload || drawable;
    if (!sprite) return;
    const direct = sprite.getGpuWorldRecords?.() || sprite._gpuWorldRecords || sprite._gpuFrameRecord;
    const multiple = Array.isArray(direct);
    if (!direct || (multiple && !direct.length)) return;
    // V5 / V9 — a body receives light at its own foot (V7's placement value,
    // never a painter sort pinned behind a building) and carries its owner's
    // integer slot, so an attention light lights only its own body (2.5). A
    // body has no front corner (frontCornerY stays -1): its frontCornerX
    // carries its vertical axis, around which the loop wraps a lamp-side fill.
    const footY = Math.round(Number.isFinite(sprite._placeY) ? sprite._placeY : finite(sprite.y));
    const axisX = Math.round(Number.isFinite(sprite._placeX) ? sprite._placeX : finite(sprite.x));
    const ownerSlot = ownerSlotFor(sprite.agent?.id);
    const supportH = sprite._currentBridgeLift?.() ?? sprite.supportH ?? 0;
    // Plan 2.3 — the sprite owns its ground marks (one baked contact shadow
    // plus a ring only for selection/hover/action-needed), shared pixel for
    // pixel with the Canvas fallback and painted just before the body.
    const ground = sprite.getGpuGroundRecords?.(sequence - 0.01);
    if (ground) for (let i = 0; i < ground.length; i++) records.push(ground[i]);
    // Keep the producer's extensible record separate. Atlas packing mutates
    // the copy and reflections clone it before either backend normalizes it.
    const count = multiple ? direct.length : 1;
    for (let index = 0; index < count; index++) {
        const record = multiple ? direct[index] : direct;
        records.push({
            ...record,
            id: record.id || `agent:${sprite.agent?.id || sequence}:${index}`,
            stableKey: record.stableKey || sprite.agent?.id || `agent:${sequence}`,
            textureKey: record.textureKey || `agent:${sprite._spriteProfileKey || sprite.agent?.id || sequence}`,
            material: record.material ?? materialClassId(gpuMaterialNameForProvider(sprite.agent?.provider)),
            elevation: record.elevation ?? 0.52,
            occluder: record.occluder ?? 0.58,
            supportH,
            sublayerRank: 7,
            footY: record.footY ?? footY,
            frontCornerX: record.frontCornerX ?? axisX,
            ownerSlot: record.ownerSlot ?? ownerSlot,
            sequence: sequence + index / 100,
        });
    }
}

// B.2 — the agent atlases are CPU-backed. Their sources (composed and LOD
// sheets, sidecars, strips) are CPU canvases or images, so a GPU-backed atlas
// made Chrome keep a GPU copy of every source it ever drew (~2.6 MB per
// composed sheet, 1.5 MB per LOD sheet in the GPU process), and its sub-rect
// texture patches read the GPU canvas back. The context is bound here, with
// the attribute, before any other getContext call can pick the backing.
function createAgentAtlasCanvas() {
    const atlas = document.createElement('canvas');
    atlas.getContext?.('2d', { alpha: true, willReadFrequently: true });
    return atlas;
}

function ensureAgentChannelAtlas(renderer, property, width, height, cell, state) {
    let atlas = renderer[property];
    let resized = false;
    if (!atlas && typeof document !== 'undefined') {
        atlas = createAgentAtlasCanvas();
        renderer[property] = atlas;
        resized = true;
    }
    if (!atlas) {
        state.atlas = null;
        state.resized = false;
        return state;
    }
    if (atlas.width !== width || atlas.height !== height || state.cell !== cell) {
        atlas.width = width;
        atlas.height = height;
        resized = true;
    }
    if (resized) state.occupied = new Map();
    state.cell = cell;
    state.atlas = atlas;
    state.resized = resized;
    return state;
}

function agentChannelRect(record, source) {
    // Equipped bodies use an unpadded channel sheet inside the padded slot.
    if (record.channelRect) return record.channelRect;
    const { width, height } = source;
    if (width === record.sw && height === record.sh) {
        return { sx: 0, sy: 0, sw: width, sh: height, dx: 0, dy: 0 };
    }
    if (width >= (record.sx || 0) + record.sw && height >= (record.sy || 0) + record.sh) {
        return { sx: record.sx, sy: record.sy, sw: record.sw, sh: record.sh, dx: 0, dy: 0 };
    }
    return {
        sx: 0, sy: 0, sw: width, sh: height,
        dx: Math.max(0, Math.floor((record.sw - width) / 2)),
        dy: Math.max(0, Math.floor((record.sh - height) / 2)),
    };
}

// 4.7 — full-rate gait on the resident path. A walking, on-screen, non-LOD
// body (its record carries `walkStrip`, built by AgentGpuOverlayRenderer)
// holds WALK_FRAMES consecutive cells after the pose bands, wrapping across
// rows just like a pose cell. A strip cell is copied and uploaded
// the first time its frame shows, so a strip costs at most one cell upload
// per frame change and none once the stride has cycled. Moving the strip or
// changing its key (direction, tool, sheet, channels, pose) refills it. Idle, posed and
// crowd-LOD bodies keep their single slot on the 125 ms cadence. The band
// grows in quanta, capped by count and by pixels per atlas (albedo and every
// channel atlas share the geometry), so the agent atlases stay a bounded
// share of the 160 MiB texture cache.
const WALK_STRIP_CAP = 24;
const WALK_STRIP_QUANTUM = 4;
const WALK_STRIP_BUDGET_PX = 2 * 1024 * 1024;

function walkStripEligible(record, cell) {
    const strip = record.walkStrip;
    if (!strip || strip.cells?.length !== WALK_FRAMES) return false;
    if (!Number.isInteger(strip.frame) || strip.frame < 0 || strip.frame >= WALK_FRAMES) return false;
    for (let frame = 0; frame < WALK_FRAMES; frame++) {
        const source = strip.cells[frame];
        if (!source?.source || !(source.sw <= cell) || !(source.sh <= cell)) return false;
    }
    return true;
}

function walkStripCapacity(renderer, eligibleCount, cell, rosterChanged) {
    const limit = Math.min(WALK_STRIP_CAP, Math.floor(WALK_STRIP_BUDGET_PX / (WALK_FRAMES * cell * cell)));
    const sameCell = renderer._gpuAgentStripCell === cell;
    let capacity = rosterChanged || !sameCell ? 0 : renderer._gpuAgentStripCapacity || 0;
    const needed = Math.min(limit, eligibleCount);
    if (needed > capacity) capacity = Math.min(limit, Math.ceil(needed / WALK_STRIP_QUANTUM) * WALK_STRIP_QUANTUM);
    if (capacity !== renderer._gpuAgentStripCapacity || !sameCell || !renderer._gpuAgentStrips) {
        renderer._gpuAgentStrips = Array.from({ length: capacity }, () => ({ owner: null, key: '', filled: 0, used: 0 }));
        renderer._gpuAgentStripOwners = new Map();
    }
    renderer._gpuAgentStripCapacity = capacity;
    renderer._gpuAgentStripCell = cell;
    return capacity;
}

// Holders keep their strip while they walk (a reassigned strip refills);
// newcomers take a never-used or least-recently-used free strip, and an
// action-needed, selected or hovered walker may displace an ambient one.
function assignWalkStrips(renderer, eligible) {
    const assigned = renderer._gpuAgentStripAssigned ||= new Map();
    assigned.clear();
    const strips = renderer._gpuAgentStrips || [];
    if (!strips.length || !eligible.length) return assigned;
    const owners = renderer._gpuAgentStripOwners ||= new Map();
    const tick = renderer._gpuAgentStripTick = (renderer._gpuAgentStripTick || 0) + 1;
    const taken = new Set();
    const wanting = [];
    for (const record of eligible) {
        const index = owners.get(record.id);
        if (index !== undefined && strips[index]?.owner === record.id) {
            assigned.set(record.id, index);
            taken.add(index);
        } else {
            wanting.push(record);
        }
    }
    if (wanting.length) {
        const free = [];
        for (let index = 0; index < strips.length; index++) if (!taken.has(index)) free.push(index);
        free.sort((a, b) => (strips[a].owner ? 1 : 0) - (strips[b].owner ? 1 : 0) || strips[a].used - strips[b].used);
        // Past capacity the walkers nearest the middle of the view win; the
        // rest keep the slot cadence.
        const camera = renderer.camera;
        const midX = (renderer._screenWidth?.() || 0) / 2;
        const midY = (renderer._screenHeight?.() || 0) / 2;
        const centreDistance = (record) => {
            const point = camera?.worldToScreen?.(finite(record.x) + finite(record.width) / 2, finite(record.y) + finite(record.height));
            return point ? Math.hypot(point.x - midX, point.y - midY) : 0;
        };
        if (wanting.length > free.length) {
            for (const record of wanting) record._stripDistance = centreDistance(record);
        }
        wanting.sort((a, b) => (b.urgentPose ? 1 : 0) - (a.urgentPose ? 1 : 0)
            || (a._stripDistance || 0) - (b._stripDistance || 0));
        for (const record of wanting) {
            let index = free.shift();
            if (index === undefined && record.urgentPose) {
                const ambient = eligible.find(other => !other.urgentPose && assigned.has(other.id));
                if (ambient) {
                    index = assigned.get(ambient.id);
                    assigned.delete(ambient.id);
                }
            }
            if (index === undefined) break;
            const strip = strips[index];
            if (strip.owner) owners.delete(strip.owner);
            strip.owner = record.id;
            strip.key = '';
            strip.filled = 0;
            owners.set(record.id, index);
            assigned.set(record.id, index);
        }
    }
    for (const index of assigned.values()) strips[index].used = tick;
    return assigned;
}

function atlasCellUpdate(source, { x, y }, width, height, baseRevision) {
    return { x, y, sx: x, sy: y, width: Math.ceil(width), height: Math.ceil(height), source, baseRevision };
}

// Occupancy belongs to the physical cell. A replacement without a sidecar
// must erase the previous owner's pixels, even if its pose band was discarded.
function paintAgentChannels(channels, record, cellIndex, origin, cell) {
    for (const { name, state, updates, baseRevision } of channels) {
        if (!state.atlas) continue;
        const old = state.occupied.get(cellIndex);
        const source = record[name];
        if (!source && !old) continue;
        const ctx = state.atlas.getContext('2d', { alpha: true });
        ctx.imageSmoothingEnabled = false;
        if (old) ctx.clearRect(old.x, old.y, old.width, old.height);
        let painted;
        if (source) {
            const rect = agentChannelRect(record, source);
            const x = origin.x + rect.dx;
            const y = origin.y + rect.dy;
            const width = Math.min(rect.sw, cell - rect.dx);
            const height = Math.min(rect.sh, cell - rect.dy);
            ctx.drawImage(source, rect.sx, rect.sy, width, height, x, y, width, height);
            painted = { x, y, width: Math.ceil(width), height: Math.ceil(height) };
            state.occupied.set(cellIndex, painted);
        } else {
            state.occupied.delete(cellIndex);
        }
        if (!state.resized) {
            // Include the vacated border when a padded or clipped pose shrinks.
            const before = old || painted;
            const after = painted || old;
            const x = Math.min(before.x, after.x);
            const y = Math.min(before.y, after.y);
            const width = Math.max(before.x + before.width, after.x + after.width) - x;
            const height = Math.max(before.y + before.height, after.y + after.height) - y;
            updates.push(atlasCellUpdate(state.atlas, { x, y }, width, height, baseRevision));
        }
    }
}

function fillWalkStrips(renderer, agentRecords, assigned, layout) {
    const strips = renderer._gpuAgentStrips || [];
    const { cell, columns, stripBase, atlas, resized, stripsMoved, channels } = layout;
    // A moved base invalidates even the strips whose walkers are off screen.
    if (stripsMoved) {
        for (const strip of strips) strip.filled = 0;
        for (const id of assigned.keys()) renderer._gpuAgentAtlasFrameKeys?.delete(id);
    }
    if (!assigned.size) return;
    const ctx = atlas.getContext('2d', { alpha: true });
    ctx.imageSmoothingEnabled = false;
    let fills = 0;
    for (const record of agentRecords) {
        const index = assigned.get(record.id);
        if (index === undefined) continue;
        const strip = strips[index];
        // The walk-strip key moves whenever a probed cell's sheet or channel
        // source moves. A reactivated channel also invalidates the filled bits.
        const key = [
            record.textureKey,
            record.textureRevision,
            record.walkStrip.key,
            record.poseKey || '',
        ].join(':');
        if (strip.key !== key) {
            strip.key = key;
            strip.filled = 0;
        }
        const frame = record.walkStrip.frame;
        const bit = 1 << frame;
        if (strip.filled & bit) continue;
        const source = record.walkStrip.cells[frame];
        const cellIndex = stripBase + index * WALK_FRAMES + frame;
        const origin = agentCellOrigin(cellIndex, columns, cell);
        ctx.clearRect(origin.x, origin.y, cell, cell);
        ctx.drawImage(source.source, source.sx, source.sy, source.sw, source.sh, origin.x, origin.y, source.sw, source.sh);
        if (!resized) renderer._gpuAgentAlbedoTextureUpdates.push(atlasCellUpdate(atlas, origin, source.sw, source.sh, layout.albedoBase));
        paintAgentChannels(channels, source, cellIndex, origin, cell);
        strip.filled |= bit;
        fills++;
    }
    if (fills) renderer._gpuAgentFrameAtlasRevision++;
}

// FP-6 — resident idle and pose bands. A body cycles a few frames (four
// idle frames, a pose's beats); each body owns a band of up to IDLE_FRAMES
// cells, keyed like its slot key, so a frame it has already shown is
// re-sampled where it lies instead of redrawn and re-uploaded into all three
// atlases. A frame not in the band takes the least recently shown cell, so
// after one cycle an idle bob costs no upload. Bands shrink to fit
// AGENT_BAND_BUDGET_PX per atlas (down to one cell: the slot cadence as
// before), the walk-strip rule's bound. Channel cells of a profile without
// that sidecar stay transparent and are never patched again.
const AGENT_BAND_CELLS = IDLE_FRAMES;
const AGENT_BAND_BUDGET_PX = 2 * 1024 * 1024;
const AGENT_ATLAS_ROW_QUANTUM = 3;

function agentBandCells(capacity, cell) {
    const fit = Math.floor(AGENT_BAND_BUDGET_PX / Math.max(1, capacity * cell * cell));
    return Math.max(1, Math.min(AGENT_BAND_CELLS, fit));
}

function agentBandFor(bands, id, size) {
    let band = bands.get(id);
    if (!band) {
        band = {
            keys: new Array(size).fill(''),
            used: new Array(size).fill(0),
            shown: 0,
        };
        bands.set(id, band);
    }
    return band;
}

// The band's least recently shown cell (an empty one first).
function agentBandVictim(band) {
    let victim = 0;
    for (let index = 0; index < band.keys.length; index++) {
        if (!band.keys[index]) return index;
        if (band.used[index] < band.used[victim]) victim = index;
    }
    return victim;
}

// The atlas is as large as the bodies it draws. Up to AGENT_ATLAS_ROSTER_RESERVE
// residents each keep a slot, on screen or not, so a small village never
// reallocates as the camera moves. A larger roster gets slots only as its
// bodies are drawn: a new body takes a free slot, then the slot of a body no
// longer drawn, and only then grows the atlas by a quantum. An atlas at least
// twice the size it needs for AGENT_ATLAS_SLACK_PACKS packs in a row is packed
// again from empty, and one with nothing to draw that long is released.
const AGENT_ATLAS_ROSTER_RESERVE = 32;
const AGENT_ATLAS_SLOT_QUANTUM = 16;
const AGENT_ATLAS_SLACK_PACKS = 240;

// The sorted roster, or null while it is the one the slots were assigned for.
function changedAgentRoster(renderer) {
    const sprites = renderer.agentSprites;
    const known = renderer._gpuAgentAtlasRoster;
    if (renderer._gpuAgentAtlasRosterSignature && known?.length === (sprites?.size || 0)) {
        let index = 0;
        let same = true;
        for (const id of sprites?.keys?.() || []) {
            if (known[index++] !== id) {
                same = false;
                break;
            }
        }
        if (same) return null;
    }
    const roster = renderer._gpuAgentAtlasRoster = [...(sprites?.keys?.() || [])];
    // Cleared by a volatile release (WorldBackendController), which also
    // empties the slots.
    renderer._gpuAgentAtlasRosterSignature = 'assigned';
    return [...roster].sort();
}

function forgetAgentSlot(renderer, id) {
    renderer._gpuAgentAtlasSlots?.delete(id);
    renderer._gpuAgentAtlasFrameKeys?.delete(id);
    renderer._gpuAgentAtlasBands?.delete(id);
    renderer._gpuAgentAtlasPoses?.delete(id);
}

function resetAgentSlots(renderer) {
    renderer._gpuAgentAtlasSlots?.clear();
    renderer._gpuAgentAtlasFrameKeys?.clear();
    renderer._gpuAgentAtlasBands?.clear();
    renderer._gpuAgentAtlasPoses?.clear();
    renderer._gpuAgentAtlasFreeSlots = [];
    renderer._gpuAgentAtlasNextSlot = 0;
    renderer._gpuAgentAtlasCapacity = 0;
    renderer._gpuAgentAtlasRosterSignature = '';
    renderer._gpuAgentAtlasSlackPacks = 0;
}

function releaseAtlasCanvas(canvas) {
    if (!canvas) return;
    canvas.width = 0;
    canvas.height = 0;
}

function releaseIdleAgentAtlas(renderer) {
    if (!renderer?._gpuAgentFrameAtlas) return;
    renderer._gpuAgentAtlasIdlePacks = (renderer._gpuAgentAtlasIdlePacks || 0) + 1;
    if (renderer._gpuAgentAtlasIdlePacks < AGENT_ATLAS_SLACK_PACKS) return;
    for (const page of ['_gpuAgentFrameAtlas', '_gpuAgentMaterialAtlas', '_gpuAgentEmissiveAtlas']) {
        releaseAtlasCanvas(renderer[page]);
        renderer[page] = null;
    }
    renderer._gpuAgentMaterialAtlasState = null;
    renderer._gpuAgentEmissiveAtlasState = null;
    resetAgentSlots(renderer);
}

/**
 * Gives every record of this frame a slot and drops the departed. Returns
 * `{ slots, capacity, newSlot, rosterChanged }`: `capacity` slots cover every
 * index handed out.
 */
function assignAgentSlots(renderer, agentRecords) {
    const count = agentRecords.length;
    const rosterSize = renderer.agentSprites?.size || 0;
    const reserved = rosterSize <= AGENT_ATLAS_ROSTER_RESERVE ? rosterSize : 0;
    const wanted = Math.max(count, reserved);
    const oversized = (renderer._gpuAgentAtlasNextSlot || 0) > AGENT_ATLAS_ROSTER_RESERVE
        && wanted * 2 <= renderer._gpuAgentAtlasNextSlot;
    renderer._gpuAgentAtlasSlackPacks = oversized ? (renderer._gpuAgentAtlasSlackPacks || 0) + 1 : 0;
    if (renderer._gpuAgentAtlasSlackPacks >= AGENT_ATLAS_SLACK_PACKS) resetAgentSlots(renderer);

    const slots = renderer._gpuAgentAtlasSlots ||= new Map();
    const roster = changedAgentRoster(renderer);
    const free = renderer._gpuAgentAtlasFreeSlots ||= [];
    let nextSlot = renderer._gpuAgentAtlasNextSlot || 0;
    let newSlot = false;
    if (roster) {
        // Keep surviving bands in place. A new body or attachment takes a
        // departed slot before the atlas grows, even if it sorts first.
        const live = new Set(roster.map(id => `agent:${id}`));
        for (const record of agentRecords) live.add(record.id);
        const occupied = new Set();
        nextSlot = 0;
        for (const [id, index] of slots) {
            if (live.has(id)) {
                occupied.add(index);
                nextSlot = Math.max(nextSlot, index + 1);
            } else {
                forgetAgentSlot(renderer, id);
            }
        }
        free.length = 0;
        for (let i = nextSlot - 1; i >= 0; i--) if (!occupied.has(i)) free.push(i);
        if (reserved) {
            for (const id of live) {
                if (slots.has(id)) continue;
                slots.set(id, free.pop() ?? nextSlot++);
                newSlot = true;
            }
        }
    }
    let idle = null;
    for (const record of agentRecords) {
        if (slots.has(record.id)) continue;
        let slot = free.pop();
        if (slot === undefined && !reserved && nextSlot >= (renderer._gpuAgentAtlasCapacity || 0)) {
            if (!idle) {
                const drawn = new Set();
                for (const other of agentRecords) drawn.add(other.id);
                idle = [];
                for (const id of slots.keys()) if (!drawn.has(id)) idle.push(id);
                // The longest-held slot goes first.
                idle.reverse();
            }
            const id = idle.pop();
            if (id !== undefined) {
                slot = slots.get(id);
                forgetAgentSlot(renderer, id);
            }
        }
        slots.set(record.id, slot ?? nextSlot++);
        newSlot = true;
    }
    renderer._gpuAgentAtlasNextSlot = nextSlot;
    // The grid holds every assigned slot: an extra record id (a candle, a
    // tankard, a seat stone) keeps its slot until the roster changes, so the
    // records present can be fewer than the slots handed out.
    let capacity = Math.max(wanted, nextSlot, 1);
    if (rosterSize > AGENT_ATLAS_ROSTER_RESERVE) {
        capacity = Math.ceil(capacity / AGENT_ATLAS_SLOT_QUANTUM) * AGENT_ATLAS_SLOT_QUANTUM;
    }
    renderer._gpuAgentAtlasCapacity = capacity;
    return { slots, capacity, newSlot, rosterChanged: Boolean(roster) };
}

function agentCellOrigin(cellIndex, columns, cell) {
    return { x: (cellIndex % columns) * cell, y: Math.floor(cellIndex / columns) * cell };
}

// B.2 — agent material and occluder travel as one packed geometry channel
// (V9 flag 32: R material id, G height, B strength, A presence), so the atlas
// keeps two channel canvases (packed geometry, emissive) beside the albedo.
// The occluder channel's frame toggle gates the packed geometry in the shader
// (`u_packedGeometry`), so the channel never needs a skip/restore repack.
export function packGpuAgentFrameAtlas(renderer, records, candidates = records) {
    finishAgentLayerFrame();
    agentPaletteLut.used.clear();
    // Compact the painter pass's candidate scratch in place. Standalone
    // callers hand us their original list, which must keep all its layers.
    const agentRecords = candidates === records ? [] : candidates;
    let count = 0;
    for (let i = 0; i < candidates.length; i++) {
        const record = candidates[i];
        if (!record.sharedLayer && String(record.id || '').startsWith('agent:')) agentRecords[count++] = record;
        if (!record.paletteIdentity) continue;
        record.recolorRow = agentPaletteLut.rowFor(record.paletteIdentity);
        record.recolorIndex = record.recolorRow !== 0;
        if (!record.recolorIndex) {
            // More than 1,020 distinct identities visible in this frame.
            canvasOverflowRecord(record);
        }
    }
    agentRecords.length = count;
    if (typeof document === 'undefined') return records;
    if (!count) {
        releaseIdleAgentAtlas(renderer);
        return records;
    }
    renderer._gpuAgentAtlasIdlePacks = 0;
    let cell = 1;
    let hasMaterialSource = false;
    let hasEmissiveSource = false;
    for (const record of agentRecords) {
        cell = Math.max(cell, Math.ceil(Math.max(record.sw || 1, record.sh || 1)));
        hasMaterialSource ||= Boolean(record.materialSource);
        hasEmissiveSource ||= Boolean(record.emissiveSource);
    }
    const { slots, capacity, newSlot, rosterChanged } = assignAgentSlots(renderer, agentRecords);
    const bandCells = agentBandCells(capacity, cell);
    const stripBase = capacity * bandCells;
    const columns = Math.ceil(Math.sqrt(stripBase));
    const cellChanged = renderer._gpuAgentStripCell !== cell;
    const stripCandidates = agentRecords.filter(record => walkStripEligible(record, cell));
    const stripCapacity = walkStripCapacity(renderer, stripCandidates.length, cell, rosterChanged);
    const width = columns * cell;
    // A spare row lets arrivals move the strips without reallocating all three pages.
    const cells = stripBase + stripCapacity * WALK_FRAMES;
    const rowGroups = Math.ceil(cells / (columns * AGENT_ATLAS_ROW_QUANTUM));
    const height = rowGroups * AGENT_ATLAS_ROW_QUANTUM * cell;
    const stripped = assignWalkStrips(renderer, stripCandidates);
    let atlas = renderer._gpuAgentFrameAtlas;
    let resized = false;
    if (!atlas || atlas.width !== width || atlas.height !== height) {
        releaseAtlasCanvas(atlas);
        atlas = createAgentAtlasCanvas();
        atlas.width = width;
        atlas.height = height;
        renderer._gpuAgentFrameAtlas = atlas;
        renderer._gpuAgentFrameAtlasSignature = '';
        renderer._gpuAgentFrameAtlasRevision = 0;
        renderer._gpuAgentAtlasFrameKeys = new Map();
        resized = true;
    }
    const frameKeys = renderer._gpuAgentAtlasFrameKeys ||= new Map();
    const poses = renderer._gpuAgentAtlasPoses ||= new Map();
    const desiredKeys = renderer._gpuAgentAtlasDesiredKeys ||= [];
    desiredKeys.length = agentRecords.length;
    let changed = resized || newSlot;
    let missingFrame = false;
    const dirtyRecords = [];
    for (let index = 0; index < agentRecords.length; index++) {
        const record = agentRecords[index];
        if (stripped.has(record.id)) {
            // A strip holder skips the slot cadence; its slot is left as is.
            desiredKeys[index] = `strip:${record.id}`;
            continue;
        }
        const key = [
            record.id,
            record.textureKey,
            record.sx,
            record.sy,
            record.sw,
            record.sh,
            record.textureRevision,
            record.channelRevision ?? record.sidecarRevision,
            record.materialSource ? 'material' : '',
            record.emissiveSource ? 'emissive' : '',
            record.poseKey || '',
        ].join(':');
        desiredKeys[index] = key;
        if (frameKeys.get(record.id) !== key) {
            changed = true;
            dirtyRecords.push(record);
        }
        if (!frameKeys.has(record.id)) missingFrame = true;
    }
    const materialAtlasState = renderer._gpuAgentMaterialAtlasState ||= { atlas: null, resized: false };
    const emissiveAtlasState = renderer._gpuAgentEmissiveAtlasState ||= { atlas: null, resized: false };
    const layoutChanged = cellChanged || renderer._gpuAgentAtlasBandCells !== bandCells;
    const channelAppeared = (hasMaterialSource && !materialAtlasState.atlas) || (hasEmissiveSource && !emissiveAtlasState.atlas);
    if (hasMaterialSource) {
        ensureAgentChannelAtlas(renderer, '_gpuAgentMaterialAtlas', width, height, cell, materialAtlasState);
    } else {
        materialAtlasState.atlas = null;
        if (resized) releaseAtlasCanvas(renderer._gpuAgentMaterialAtlas);
        materialAtlasState.resized = false;
    }
    if (hasEmissiveSource) {
        ensureAgentChannelAtlas(renderer, '_gpuAgentEmissiveAtlas', width, height, cell, emissiveAtlasState);
    } else {
        emissiveAtlasState.atlas = null;
        if (resized) releaseAtlasCanvas(renderer._gpuAgentEmissiveAtlas);
        emissiveAtlasState.resized = false;
    }
    const rebuild = resized || layoutChanged || channelAppeared;
    const bands = renderer._gpuAgentAtlasBands ||= new Map();
    if (rebuild) {
        bands.clear();
        frameKeys.clear();
        changed = true;
    }
    const stripsMoved = rebuild || renderer._gpuAgentStripBase !== stripBase;
    renderer._gpuAgentAtlasBandCells = bandCells;
    renderer._gpuAgentStripBase = stripBase;
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const cadenceElapsed = now - (renderer._gpuAgentAtlasUpdatedAt || 0) >= 125;
    // Direction/tool changes and individually important actors must keep body
    // and attachment poses in the same frame. Ambient animation stays at 8 Hz.
    const immediate = new Set(dirtyRecords.filter(record => record.urgentPose
        || (poses.has(record.id) && poses.get(record.id) !== record.poseKey)));
    const force = rebuild || newSlot || missingFrame || !frameKeys.size;
    // Pose bands and walk strips can both advance the atlas in one build.
    // Every patch in the combined list starts at the same resident revision.
    const albedoBase = renderer._gpuAgentFrameAtlasRevision;
    renderer._gpuAgentAlbedoTextureUpdates = [];
    renderer._gpuAgentMaterialTextureUpdates = [];
    renderer._gpuAgentEmissiveTextureUpdates = [];
    const tick = renderer._gpuAgentBandTick = (renderer._gpuAgentBandTick || 0) + 1;
    let drawnCells = 0;
    const channels = [
        {
            name: 'materialSource', state: materialAtlasState,
            updates: renderer._gpuAgentMaterialTextureUpdates, baseRevision: renderer._gpuAgentMaterialRevision ?? 0,
        },
        {
            name: 'emissiveSource', state: emissiveAtlasState,
            updates: renderer._gpuAgentEmissiveTextureUpdates, baseRevision: renderer._gpuAgentEmissiveRevision ?? 0,
        },
    ];
    if (changed && (force || cadenceElapsed || immediate.size)) {
        const ctx = atlas.getContext('2d', { alpha: true });
        ctx.imageSmoothingEnabled = false;
        for (let index = 0; index < agentRecords.length; index++) {
            const record = agentRecords[index];
            if (stripped.has(record.id)) continue;
            const key = desiredKeys[index];
            if (frameKeys.get(record.id) === key) continue;
            if (!force && !cadenceElapsed && !immediate.has(record)) continue;
            const slot = slots.get(record.id) || 0;
            const band = agentBandFor(bands, record.id, bandCells);
            let bandIndex = band.keys.indexOf(key);
            if (bandIndex < 0) {
                bandIndex = agentBandVictim(band);
                const cellIndex = slot * bandCells + bandIndex;
                const origin = agentCellOrigin(cellIndex, columns, cell);
                ctx.clearRect(origin.x, origin.y, cell, cell);
                ctx.drawImage(record.source, record.sx, record.sy, record.sw, record.sh, origin.x, origin.y, record.sw, record.sh);
                if (!resized) renderer._gpuAgentAlbedoTextureUpdates.push(atlasCellUpdate(atlas, origin, record.sw, record.sh, albedoBase));
                paintAgentChannels(channels, record, cellIndex, origin, cell);
                band.keys[bandIndex] = key;
                drawnCells++;
            }
            band.shown = bandIndex;
            band.used[bandIndex] = tick;
            frameKeys.set(record.id, key);
            poses.set(record.id, record.poseKey);
        }
        renderer._gpuAgentFrameAtlasSignature = desiredKeys.slice().sort().join('|');
        // A frame re-sampled from its band changes no texel: the revision (and
        // with it an upload) moves only when a cell was drawn.
        if (drawnCells || resized) renderer._gpuAgentFrameAtlasRevision++;
        if (cadenceElapsed || force) renderer._gpuAgentAtlasUpdatedAt = now;
    }
    fillWalkStrips(renderer, agentRecords, stripped, {
        cell, columns, stripBase, atlas, resized, stripsMoved, channels, albedoBase,
    });
    if (channels.some(({ updates, state }) => updates.length || state.resized)) {
        renderer._gpuAgentSidecarRevision = (renderer._gpuAgentSidecarRevision || 0) + 1;
    }
    // FP-6 — each channel atlas has its own revision: a frame that patches
    // only the material atlas (a profile without an emissive sidecar) must not
    // re-upload the emissive one, which a revision without patches would.
    for (const { name: channel, state, updates } of channels) {
        const revisionKey = channel === 'materialSource' ? '_gpuAgentMaterialRevision' : '_gpuAgentEmissiveRevision';
        if (updates.length || state.resized) renderer[revisionKey] = (renderer[revisionKey] || 0) + 1;
    }
    for (const record of agentRecords) {
        const slot = slots.get(record.id) || 0;
        const stripIndex = stripped.get(record.id);
        const cellIndex = stripIndex === undefined
            ? slot * bandCells + (bands.get(record.id)?.shown || 0)
            : stripBase + stripIndex * WALK_FRAMES + record.walkStrip.frame;
        const origin = agentCellOrigin(cellIndex, columns, cell);
        record.source = atlas;
        record.sourceWidth = width;
        record.sourceHeight = height;
        record.sx = origin.x;
        record.sy = origin.y;
        record.textureKey = 'agent-frame-atlas';
        record.textureRevision = renderer._gpuAgentFrameAtlasRevision;
        record.textureUpdates = renderer._gpuAgentAlbedoTextureUpdates;
        // Pack the authored channels into the same slot geometry as albedo so
        // the GL batch can bind one frame-local material/emissive source for
        // every agent. Empty slots stay transparent and use the profile/default
        // record values without inferring emission from albedo.
        record.materialSource = materialAtlasState.atlas;
        record.emissiveSource = emissiveAtlasState.atlas;
        record.packedGeometry = Boolean(materialAtlasState.atlas);
        record.sidecarKey = materialAtlasState.atlas || emissiveAtlasState.atlas
            ? 'agent-frame-atlas:channels'
            : '';
        record.sidecarRevision = materialAtlasState.atlas || emissiveAtlasState.atlas
            ? renderer._gpuAgentSidecarRevision || 0
            : null;
        record.materialTextureUpdates = renderer._gpuAgentMaterialTextureUpdates;
        record.emissiveTextureUpdates = renderer._gpuAgentEmissiveTextureUpdates;
        record.materialRevision = materialAtlasState.atlas ? renderer._gpuAgentMaterialRevision || 0 : null;
        record.emissiveRevision = emissiveAtlasState.atlas ? renderer._gpuAgentEmissiveRevision || 0 : null;
    }
    return records;
}

function uniqueAssetBytes(assets, id) {
    const dims = assets?.getDims?.(id);
    if (dims) return Math.max(0, dims.w) * Math.max(0, dims.h) * 4;
    const image = assets?.get?.(id);
    return Math.max(0, image?.width || 0) * Math.max(0, image?.height || 0) * 4;
}

function decideAtlasCategories(renderer, drawables = []) {
    const assets = renderer?.assets;
    const atlas = assets?.getAtlas?.('world-pilot', 'albedo');
    const atlasBytes = atlas ? atlas.width * atlas.height * 4 : 0;
    const buildings = renderer ? (renderer._gpuAtlasBuildings ||= new Map()) : new Map();
    const props = renderer ? (renderer._gpuAtlasProps ||= new Map()) : new Map();
    buildings.clear();
    props.clear();
    let buildingBytes = 0;
    let propBytes = 0;
    const list = drawables || [];
    for (let index = 0; index < list.length; index++) {
        const drawable = list[index];
        const kind = drawable?.kind;
        if (typeof kind !== 'string') continue;
        if (kind.startsWith('building')) {
            const id = drawable.payload?.entry?.id || drawable.entry?.id;
            if (!id || buildings.has(id) || !assets?.getAtlasFrame?.(id)) continue;
            const bytes = uniqueAssetBytes(assets, id);
            buildings.set(id, bytes);
            buildingBytes += bytes;
        } else if (kind.startsWith('prop')) {
            const sprite = drawable.payload?.sprite || drawable.sprite;
            const id = sprite?.id;
            if (!id || !PILOT_PROP_ID_SET.has(id) || props.has(id) || !assets?.getAtlasFrame?.(id)) continue;
            const bytes = uniqueAssetBytes(assets, id);
            props.set(id, bytes);
            propBytes += bytes;
        }
    }
    const atlasResident = Boolean(renderer?._gpuAtlasResident);
    const building = shouldUseAtlasForCategory({
        category: 'building',
        atlasBytes,
        individualBytes: buildingBytes,
        recordCount: buildings.size,
        atlasResident,
    });
    const prop = shouldUseAtlasForCategory({
        category: 'prop',
        atlasBytes,
        individualBytes: propBytes,
        recordCount: props.size,
        atlasResident: atlasResident || building,
    });
    if ((building || prop) && renderer) renderer._gpuAtlasResident = true;
    return {
        building,
        prop,
        atlasBytes,
        buildingIds: buildings.size,
        propIds: props.size,
        buildingBytes,
        propBytes,
    };
}

function sourceKindCensus(records = [], decision = {}, seenScratch = null) {
    let atlasRecords = 0;
    let individualRecords = 0;
    let uploadBytesEstimate = 0;
    const seenTextures = seenScratch || new Set();
    seenTextures.clear();
    for (let index = 0; index < records.length; index++) {
        const record = records[index];
        const kind = record.sourceKind
            || (String(record.textureKey || '').startsWith('world-pilot')
                ? 'atlas'
                : 'individual');
        if (kind === 'atlas') atlasRecords += 1;
        else individualRecords += 1;
        const key = record.textureKey || record.id;
        if (seenTextures.has(key)) continue;
        seenTextures.add(key);
        uploadBytesEstimate += Math.max(0, record.sourceWidth || 0) * Math.max(0, record.sourceHeight || 0) * 4;
        const src = record.source;
        const mat = record.materialSource;
        if (mat && mat !== src) uploadBytesEstimate += Math.max(0, mat.width || 0) * Math.max(0, mat.height || 0) * 4;
        const emi = record.emissiveSource;
        if (emi && emi !== src) uploadBytesEstimate += Math.max(0, emi.width || 0) * Math.max(0, emi.height || 0) * 4;
        const occ = record.occluderSource;
        if (occ && occ !== src) uploadBytesEstimate += Math.max(0, occ.width || 0) * Math.max(0, occ.height || 0) * 4;
    }
    return {
        atlasRecords,
        individualRecords,
        uploadBytesEstimate,
        batchCount: seenTextures.size,
        categories: {
            building: decision.building ? 'atlas' : 'individual',
            prop: decision.prop ? 'atlas' : 'individual',
            terrain: 'cache',
            agent: 'frame-atlas',
        },
    };
}

// V9 / 0.6 — painter depth for the records one drawable produced. Opaque
// sprite kinds (buildings, props, bodies) opt in to writing the depth key of
// the drawable's painter sortY (the same sortY DrawablePass sorted them by);
// any other producer sets `writesDepth` itself. The drawable's ground-layer
// records (`ground:*` casts and marks) keep the far plane and never write.
const DEPTH_WRITING_KINDS = /^(?:building|prop|agent)/;

function stampPainterDepth(records, from, drawable, candidates) {
    const kindWrites = DEPTH_WRITING_KINDS.test(drawable?.kind || '');
    for (let index = from; index < records.length; index++) {
        const record = records[index];
        if (!record) continue;
        const id = record.id;
        if (record.paletteIdentity || (!record.sharedLayer && typeof id === 'string' && id.startsWith('agent:'))) {
            candidates.push(record);
        }
        if (typeof id === 'string' && id.startsWith('ground:')) continue;
        if (record.depthSortY == null) record.depthSortY = drawable.sortY;
        if (record.writesDepth == null) record.writesDepth = kindWrites;
    }
}

// NL-3 (look `nl3`, LampSilhouette.js) — each body `pointCastFor` gave a lamp
// this frame lays its silhouette down, read from its own packed atlas cell
// (no slot of its own). Sets next frame's silhouette mode (RakingLight): on
// while `nl3` > 0 and EFFECT_BUDGET `lamp-silhouettes` keeps it.
// Close-up only: below the settled zoom tier 2 (where the silhouette stops
// reading) the mode stays off and the stepped trails stay, as at `nl3` 0;
// the gate changes only on a settled camera (no wheel step, snap or glide
// in flight), never mid-flight. This frame's casts were decided under last
// frame's mode, so they are always drawn: a hand-over frame never shows both
// or neither.
const LAMP_SILHOUETTE_MIN_ZOOM = 2;

function lampSilhouetteZoomGate(renderer) {
    const camera = renderer?.camera;
    const settled = camera && !camera._zoomAnimation && !camera._snapZoom && !camera._directorGlide;
    if (settled) renderer._lampSilhouetteGate = camera.zoom >= LAMP_SILHOUETTE_MIN_ZOOM - 1e-3;
    return renderer?._lampSilhouetteGate === true;
}

const equippedLampMasks = new WeakMap();

// The cast reader samples one rectangle. Include gear outside the body cell,
// keeping the strongest coverage where two translucent rims overlap.
function equippedLampRecord(sprite, body, layers, frameKey) {
    let mask = equippedLampMasks.get(sprite);
    let same = mask?.frameKey === frameKey && mask.layout.length === layers.length;
    for (let i = 0; same && i < layers.length; i++) {
        const l = layers[i], old = mask.layout[i];
        same = old[0] === l.textureKey && old[1] === l.sx && old[2] === l.sy && old[3] === l.sw
            && old[4] === l.sh && old[5] === l.x - body.x && old[6] === l.y - body.y
            && old[7] === l.width && old[8] === l.height;
    }
    if (!same) {
        // Snapshot scalar geometry, never mutable frame records. Moving the
        // whole figure keeps its coverage, raster key and source cell.
        let x = 0, y = 0, right = 0, bottom = 0;
        const layout = layers.map(l => {
            const dx = l.x - body.x, dy = l.y - body.y;
            x = Math.min(x, dx);
            y = Math.min(y, dy);
            right = Math.max(right, dx + l.width);
            bottom = Math.max(bottom, dy + l.height);
            return [l.textureKey, l.sx, l.sy, l.sw, l.sh, dx, dy, l.width, l.height];
        });
        // Repainted in place: the raster cache reads it by content key.
        const canvas = mask?.canvas || createAgentAtlasCanvas();
        canvas.width = Math.ceil(right - x);
        canvas.height = Math.ceil(bottom - y);
        const ctx = canvas.getContext('2d');
        ctx.imageSmoothingEnabled = false;
        for (const layer of layers) {
            const source = layer.source.__cvLampCoverage || layer.source;
            ctx.drawImage(source, layer.sx, layer.sy, layer.sw, layer.sh,
                layer.x - body.x - x, layer.y - body.y - y, layer.width, layer.height);
        }
        mask = { frameKey, layout, key: frameKey + JSON.stringify(layout), x, y, canvas };
        equippedLampMasks.set(sprite, mask);
    }
    const { x, y, canvas, key } = mask;
    const { width, height } = canvas;
    return { x: body.x + x, y: body.y + y, width, height, source: canvas, sx: 0, sy: 0, sw: width, sh: height, key };
}

// Where a body stands in the view, in CSS px: whether any of it shows, and its
// foot's distance from the centre.
function lampCasterPlace(renderer, record) {
    const width = renderer._screenWidth?.() || 0;
    const height = renderer._screenHeight?.() || 0;
    const zoom = renderer.camera?.zoom || 1;
    const foot = renderer.camera?.worldToScreen?.(record.x + record.width / 2, record.y + record.height);
    if (!foot || !(width > 0) || !(height > 0)) return { onScreen: true, distance: 0 };
    const half = record.width * zoom / 2;
    return {
        onScreen: foot.x + half >= 0 && foot.x - half <= width && foot.y >= 0 && foot.y - record.height * zoom <= height,
        distance: Math.hypot(foot.x - width / 2, foot.y - height / 2),
    };
}

function insertLampSilhouetteRecords(renderer, records, at) {
    const strength = lookStrength('nl3');
    const level = renderer?.gpuWorld?._compositeQualityLevel ?? 0;
    setLampSilhouetteMode(strength > 0 && effectBudgetMode('lamp-silhouettes', level) === 'on'
        && lampSilhouetteZoomGate(renderer));
    if (!(strength > 0) || !renderer?.agentSprites?.size) {
        releaseLampSilhouettes();
        return;
    }
    let bodies = [];
    let recordsById = null;
    for (const [agentId, sprite] of renderer.agentSprites) {
        const cast = lampSilhouetteFor(sprite);
        if (!cast) continue;
        if (!recordsById) {
            recordsById = renderer._gpuLampRecordsById ||= new Map();
            recordsById.clear();
            for (let index = 0; index < records.length; index++) {
                const rec = records[index];
                if (typeof rec.id === 'string' && rec.id.startsWith('agent:')) recordsById.set(rec.id, rec);
            }
        }
        const record = recordsById.get(`agent:${agentId}`);
        if (!record?.source || !(record.width > 0) || !(record.height > 0)) continue;
        bodies.push({ agentId, sprite, record, cast });
    }
    // The cap comes before any gear mask, readback or raster.
    bodies = selectLampCasters(bodies, ({ record }) => lampCasterPlace(renderer, record));
    const layers = [];
    const frameKeys = renderer._gpuAgentAtlasFrameKeys;
    for (const body of bodies) {
        const { sprite, record } = body;
        const id = `agent:${body.agentId}`;
        // The frame in the body's atlas cell: its walk-strip key and frame,
        // else the packer's frame key for the slot.
        let contentKey = record.walkStrip
            ? `w:${record.walkStrip.key}:${record.walkStrip.frame}:${record.sx},${record.sy}`
            : `f:${record.sharedLayer ? record.textureKey : frameKeys?.get(id) || ''}:${record.sx},${record.sy}`;
        layers.length = 0;
        layers.push(record);
        const head = recordsById.get(id + '-head');
        const back = recordsById.get(id + '-weapon-back');
        const front = recordsById.get(id + '-weapon-front');
        if (head?.source) layers.push(head);
        if (back?.source) layers.push(back);
        if (front?.source) layers.push(front);
        let mask = record;
        if (layers.length > 1) {
            mask = equippedLampRecord(sprite, record, layers, contentKey);
            contentKey = mask.key;
        }
        body.record = mask;
        body.contentKey = contentKey;
    }
    recordsById?.clear();
    const shadows = lampSilhouetteRecords(bodies, {
        strength,
        field: renderer._footprintField || null,
        coast: renderer._coastField || renderer.coastField || null,
    });
    if (shadows.length) records.splice(at, 0, ...shadows);
}

// A stable serial per image object: a seasonal sheet re-derived by
// PropWinter is a new canvas, so its overlay record re-uploads.
const imageSerials = new WeakMap();
let imageSerialNext = 1;
function imageSerial(image) {
    if (!image || (typeof image !== 'object' && typeof image !== 'function')) return 0;
    let serial = imageSerials.get(image);
    if (!serial) {
        serial = imageSerialNext++;
        imageSerials.set(image, serial);
    }
    return serial;
}

// Surface-v1 — terrain-baked sprites (`_terrainSurfaceOverlays`: the
// cache-layer market stalls, well, lake shrine, the plank's `bridge.ew`) are
// flat texels of the terrain record, which reads no sprite relief page. Each
// redraws here as a `ground:terrain-surface:*` record right after the
// terrain: the very image and rounded placement the bake drew, so its
// albedo is the texels it covers, now carrying its `.surface.png` normals
// and AO. Ground band: no painter depth, the bake's ground contact; listed
// overlap partners redraw without a page to keep the bake's painter order.
// While the lamps burn the list also holds every standing baked prop, so each
// takes lamplight at its own foot (`footY`), as a sorted prop does.
export function terrainSurfaceRecords(renderer, records = [], frontier = true) {
    const overlays = renderer?._terrainSurfaceOverlays?.();
    if (!overlays?.length) return records;
    const assets = renderer.assets;
    for (let index = 0; index < overlays.length; index++) {
        const overlay = overlays[index];
        const resolved = overlay.surface && frontier ? resolveSurfacePage(assets, overlay.id, overlay.w, overlay.h) : null;
        if (overlay.surface && !resolved && !overlay.standing) continue;
        const id = `ground:terrain-surface:${overlay.key}`;
        const serial = imageSerial(overlay.image);
        const record = {
            id,
            stableKey: id,
            // One texture per image, shared by its placements (the lanterns).
            textureKey: `terrain-surface:${overlay.id}#${serial}`,
            sidecarKey: '',
            source: overlay.image,
            materialSource: null,
            emissiveSource: null,
            occluderSource: null,
            sourceWidth: overlay.w,
            sourceHeight: overlay.h,
            sx: 0,
            sy: 0,
            sw: overlay.w,
            sh: overlay.h,
            x: overlay.x,
            y: overlay.y,
            width: overlay.w,
            height: overlay.h,
            // Off the frontier an overlap partner (the river bridge) is still
            // the paving its deck was in the bake.
            footY: frontier || overlay.standing ? overlay.footY : undefined,
            supportH: BAKED_REDRAW_SUPPORT_H,
            alpha: 1,
            material: materialClassId(assets?.getMaterialMetadata?.(overlay.id)?.materialClass
                || assets?.getEntry?.(overlay.id)?.materialClass || materialForProp({ id: overlay.id })),
            elevation: 0,
            emissive: 0,
            emissiveGate: 1,
            occluder: 0,
            writesDepth: false,
            // Overlap-only redraws have no relief/sidecars and can share
            // the ordinary albedo page in their existing painter order.
            pageable: !resolved,
            textureRevision: `${overlay.id}#${serial}`,
            sidecarRevision: null,
            sequence: -0.9,
            sourceKind: 'individual',
        };
        if (resolved) registerSurface(record, overlay.id, resolved.page, resolved.dx, resolved.dy, 0, BAKED_REDRAW_SUPPORT_H);
        records.push(record);
    }
    return records;
}

export function buildGpuWorldRecords(renderer, { drawables = [] } = {}) {
    const decision = decideAtlasCategories(renderer, drawables);
    if (renderer) renderer._gpuAtlasDecision = decision;
    setAttentionLightFocus(renderer?.selectedAgent?.id);
    const records = renderer?._gpuWorldRecordScratch || [];
    records.length = 0;
    const frontier = Boolean(renderer?.gpuWorld?.frontierEnabled);
    const buildingCache = renderer ? (renderer._gpuBuildingFrameCache ||= new Map()) : new Map();
    buildingCache.clear();
    let buildingById = null;
    const frameCtx = {
        pool: beginScenePool(renderer),
        used: 0,
        frontier,
        hasCast: false,
        cast: null,
        buildings: buildingCache,
        getBuildingById(id) {
            if (!buildingById) {
                buildingById = renderer ? (renderer._gpuBuildingByIdCache ||= new Map()) : new Map();
                buildingById.clear();
                const list = renderer?.buildingRenderer?.buildings;
                if (list) {
                    for (let index = 0; index < list.length; index++) {
                        const building = list[index];
                        const key = 'building.' + building.type;
                        if (!buildingById.has(key)) buildingById.set(key, building);
                    }
                }
            }
            return buildingById.get(id);
        },
    };
    const terrain = recordForTerrain(renderer);
    if (terrain) records.push(terrain);
    // Surface-v1 — the terrain-baked props and plank tiles that carry a
    // relief page redraw in the ground band right over their own baked texels;
    // by lamplight every standing one does, on WebGL2 too.
    if (terrain && (frontier || renderer.villageLampsLit?.() === true)) terrainSurfaceRecords(renderer, records, frontier);
    // 1.3 — terrain-baked emitter props (plaza braziers, street lanterns)
    // redraw over the terrain with their emissive sidecars.
    const emitters = cacheEmitterRecords(renderer, atlasChannelRevision);
    for (let index = 0; index < emitters.length; index++) records.push(emitters[index]);
    // LA-6a / LA-6b — the far-sea phenomena, under the offshore backdrop.
    farSeaRecords(renderer, records);
    // W8.5a — the offshore backdrop (`ground:offshore:*`): the open sea's
    // far shores and western stacks, ordered with the ground records right
    // after the terrain, under the island's casts, haze, fog and every
    // drawable. Phase 2 Track 2B — the east-channel stacks, reef wreck and
    // beacon rock are `offshore-prop` depth drawables instead: their
    // `offshore:standing:*` records come from `drawable.buildGpuRecord` in
    // the loop below and write painter depth at their waterline foot.
    offshoreSceneryRecords(renderer, records);
    const haze = recordForHaze(renderer);
    if (haze) records.push(haze);
    const cue = renderer?._semanticGroundCanvas;
    if (cue && renderer._semanticGroundActive) {
        const camera = renderer.camera;
        records.push(finalizeSceneRecord({
            id: 'ground:semantics',
            stableKey: 'ground:semantics',
            textureKey: 'ground:semantics',
            sidecarKey: '',
            source: cue,
            sourceWidth: cue.width,
            sourceHeight: cue.height,
            sx: 0,
            sy: 0,
            sw: cue.width,
            sh: cue.height,
            x: -camera.renderOffsetX / camera.zoom,
            y: -camera.renderOffsetY / camera.zoom,
            width: renderer._semanticGroundViewport.width / camera.zoom,
            height: renderer._semanticGroundViewport.height / camera.zoom,
            alpha: 1,
            material: materialClassId('default'),
            elevation: 0,
            emissive: 0,
            emissiveGate: 1,
            occluder: 0,
            textureRevision: renderer._semanticGroundRevision,
            pageable: false,
            // 4.6 — its texels are backing pixels drawn at the rounded offset:
            // nearest on flight frames too (V9 fatOptOut).
            fatOptOut: true,
            // B.2 — the redraw's dirty rect (null = full upload).
            textureUpdates: renderer._semanticGroundUpdates || null,
            sequence: -0.75,
            sourceKind: 'individual',
        }));
    }
    // SD-1 — the sun's shade: over the haze and the ground cues, under every
    // contact stamp and villager mark, where the sun trails lay before it.
    const shade = shadeFieldRecord(renderer);
    if (shade) records.push(shade);
    // NL-3 — the lamp silhouettes join the ground band here (under every
    // body's contact shadow, ring and candle), once the agent atlas is packed.
    const lampShadeAt = records.length;
    const candidates = renderer ? (renderer._gpuLayerCandidates ||= []) : [];
    candidates.length = 0;
    const list = drawables || [];
    let sequence = 0;
    for (let drawIndex = 0; drawIndex < list.length; drawIndex++) {
        const drawable = list[drawIndex];
        const kind = drawable?.kind;
        const from = records.length;
        let canFinalize = false;
        let next = null;
        if (typeof kind === 'string' && kind.startsWith('building')) {
            canFinalize = emitBuildingRecords(renderer, drawable.payload || drawable, sequence, frameCtx, records);
        } else if (typeof kind === 'string' && kind.startsWith('prop')) {
            canFinalize = emitPropRecords(renderer, drawable, sequence, frameCtx, records);
        } else if (kind === 'agent') {
            emitAgentRecords(drawable, sequence, records);
        } else if (typeof drawable.buildGpuRecord === 'function') {
            next = drawable.buildGpuRecord({ renderer, sequence });
        } else if (typeof drawable.payload?.buildGpuRecord === 'function') {
            next = drawable.payload.buildGpuRecord({ renderer, drawable, sequence });
        }
        if (Array.isArray(next)) {
            for (let index = 0; index < next.length; index++) records.push(next[index]);
        } else if (next) {
            records.push(next);
        }
        if (next || kind === 'offshore-prop') {
            const assets = renderer?.assets;
            for (let i = from; i < records.length; i++) {
                const r = records[i];
                if (!r || r.reflect || r.screenSpace || r.cueRun || r.actionMark || r.blend === 'add') continue;
                const rid = r.id;
                if (typeof rid === 'string' && rid.startsWith('ground:')) continue;
                const isOffshoreStanding = kind === 'offshore-prop'
                    || (typeof rid === 'string' && rid.startsWith('offshore:standing:'));
                // A record may name its own relief page (`surfaceAssetId`) and
                // the inset of its sprite inside a padded bake (`surfaceInset`,
                // e.g. a repo stone's contact-shadow margin).
                const ownSurface = typeof r.surfaceAssetId === 'string' && r.surfaceAssetId ? r.surfaceAssetId : null;
                if (!frontier) {
                    if ((isOffshoreStanding || ownSurface) && r.surfacePage) {
                        r.surfacePage = false;
                        r.surfaceSource = null;
                    }
                    continue;
                }
                if (r.surfacePage && !isOffshoreStanding) continue;
                const surfaceId = drawable.payload?.propId
                    || drawable.payload?.assetId
                    || ownSurface
                    || (typeof r.textureKey === 'string' && r.textureKey.startsWith('offshore:')
                        ? r.textureKey.slice('offshore:'.length)
                        : null);
                if (!surfaceId) continue;
                const inset = surfaceId === ownSurface ? r.surfaceInset : null;
                const minSize = surfaceId === ownSurface ? r.surfaceMinSize : null;
                const resolved = resolveSurfacePage(assets, surfaceId, minSize?.[0] ?? r.sourceWidth, minSize?.[1] ?? r.sourceHeight);
                if (resolved) {
                    registerSurface(r, surfaceId, resolved.page,
                        resolved.dx - (finite(inset?.[0]) || 0), resolved.dy - (finite(inset?.[1]) || 0), 0, r.supportH || 0);
                } else if (isOffshoreStanding && r.surfacePage) {
                    r.surfacePage = false;
                    r.surfaceSource = null;
                }
            }
        }
        stampPainterDepth(records, from, drawable, candidates);
        if (frontier && typeof kind === 'string'
            && (kind.startsWith('prop') || kind === 'agent' || kind.startsWith('harbor-hulls'))) {
            const harborApron = renderer.harborWaterApronTiles;
            const waterMeta = renderer.waterMeta;
            for (let i = from; i < records.length; i++) {
                const r = records[i];
                if (r.reflect || r.screenSpace || r.cueRun || r.actionMark || r.blend === 'add'
                    || (r.flags & (GPU_RECORD_FLAGS.reflect | GPU_RECORD_FLAGS.screenSpace | GPU_RECORD_FLAGS.cueRun | GPU_RECORD_FLAGS.actionMark))) continue;
                const rid = r.id;
                if (typeof rid === 'string' && rid.startsWith('harbor:hull:')) {
                    r.mirrorSource = true;
                    continue;
                }
                if (!r.writesDepth || (typeof rid === 'string' && rid.startsWith('ground:'))) continue;
                const x = r.x + r.width / 2;
                const y = r.footY ?? r.depthSortY;
                const tile = Math.round(y / (2 * TILE_HALF_HEIGHT) + x / (2 * TILE_HALF_WIDTH)) + ',' + Math.round(y / (2 * TILE_HALF_HEIGHT) - x / (2 * TILE_HALF_WIDTH));
                if (harborApron?.has(tile) || waterMeta?.get(tile)?.region === 'harbor') {
                    r.mirrorSource = true;
                }
            }
        }
        if (canFinalize) {
            for (let i = from; i < records.length; i++) {
                const record = records[i];
                finalizeSceneRecord(record, !record.groundCast);
            }
        }
        sequence++;
    }
    frameCtx.pool.length = frameCtx.used;
    buildingCache.clear();
    if (buildingById) buildingById.clear();
    packGpuAgentFrameAtlas(renderer, records, candidates);
    candidates.length = 0;
    insertLampSilhouetteRecords(renderer, records, lampShadeAt);
    const ordered = renderer?._gpuWorldOrderedRecords || [];
    const groundScratch = renderer ? (renderer._gpuWorldGroundScratch ||= []) : [];
    const standingScratch = renderer ? (renderer._gpuWorldStandingScratch ||= []) : [];
    ordered.length = 0;
    groundScratch.length = 0;
    standingScratch.length = 0;
    for (let index = 0; index < records.length; index++) {
        const record = records[index];
        const id = record.id;
        if (id === 'terrain:static') ordered.push(record);
        else if (typeof id === 'string' && id.startsWith('ground:')) groundScratch.push(record);
        else standingScratch.push(record);
    }
    for (let index = 0; index < groundScratch.length; index++) ordered.push(groundScratch[index]);
    for (let index = 0; index < standingScratch.length; index++) ordered.push(standingScratch[index]);
    groundScratch.length = 0;
    standingScratch.length = 0;
    // When a daylight frame has an active work-gated emitter (awake Forge fire,
    // awake Portal, active Command braziers), the GPU renderer raises frame
    // coreEnergy to DAYTIME_WORK_BLOOM_CORE (0.36); scale all other emissive
    // records in that frame back by DAYLIGHT_PASSIVE_CORE_SCALE so passive
    // emitters keep the base 0.14 daylight core.
    if (sourceEnergyFor(renderer?._lastAtmosphere?.lighting).bucket === 'daylight') {
        let hasActiveWorkEmitter = false;
        for (let index = 0; index < ordered.length; index++) {
            const record = ordered[index];
            if (record.daytimeEmitter && record.emissiveSource && (record.emissiveGate ?? 1) > 0.01) {
                hasActiveWorkEmitter = true;
                break;
            }
        }
        if (hasActiveWorkEmitter) {
            for (let index = 0; index < ordered.length; index++) {
                const record = ordered[index];
                if (!record.daytimeEmitter && (record.emissiveSource || record.emissive > 0) && (record.emissiveGate ?? 1) > 0) {
                    ordered[index] = {
                        ...record,
                        emissiveGate: (record.emissiveGate ?? 1) * DAYLIGHT_PASSIVE_CORE_SCALE,
                    };
                }
            }
        }
    }
    if (renderer) {
        renderer._gpuWorldRecordScratch = records;
        renderer._gpuWorldOrderedRecords = ordered;
        if (renderer._wantsSourceCensus || renderer.debugOverlay?.enabled) {
            const censusSeen = renderer._gpuCensusSeenTextures ||= new Set();
            renderer._gpuMaterialPacketDiagnostics = sourceKindCensus(ordered, decision, censusSeen);
            renderer._gpuMaterialPacketDiagnostics.terrainOrigin = renderer._gpuTerrainMaterialOrigin || 'procedural';
        } else {
            renderer._gpuMaterialPacketDiagnostics = null;
        }
    }
    return ordered;
}

export function gpuMaterialNameForBuilding(type) {
    return MATERIAL_BY_BUILDING[type] || 'stone';
}

export function gpuMaterialNameForProp(sprite) {
    return materialForProp(sprite);
}
