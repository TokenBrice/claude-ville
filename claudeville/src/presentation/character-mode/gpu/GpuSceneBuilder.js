import { MAP_SIZE } from '../../../config/constants.js';
import { sceneOptions } from './GpuSceneOptions.js';
import { finite } from '../../../domain/utils/ColorMath.js';
import { atlasSourceRect, shouldUseAtlasForCategory } from '../AssetManager.js';
import { sourceEnergyFor } from '../AtmosphereState.js';
import { getBuildingMaterial, getBuildingVisual } from '../BuildingVisualRegistry.js';
import { paintCoastWaterMaterial } from '../CoastMood.js';
import { BAKED_REDRAW_SUPPORT_H, cacheEmitterRecords } from '../EmitterCuts.js';
import { TREE_SPRITES, treeSpriteKey } from '../FoliageRenderer.js';
import { landmarkFootprint } from '../FootprintField.js';
import { GROUND_CLASS, paintGroundMaterial } from '../GroundBake.js';
import { releaseLampSilhouettes, selectLampCasters, lampSilhouetteRecords } from '../LampSilhouette.js';
import { ownerSlotFor } from '../LightSourceRegistry.js';
import { lookStrength } from '../LookStrengths.js';
import { offshoreSceneryRecords } from '../OffshoreScenery.js';
import { tileToWorld, TILE_HALF_WIDTH, TILE_HALF_HEIGHT, buildingCenterToWorld } from '../Projection.js';
import {
    stampCastFor, castLightingFor, structureCast, treeCast, TREE_CAST_ALPHA, frameShadeLayer, setLampSilhouetteMode,
    lampSilhouetteFor,
} from '../RakingLight.js';
import { roomGlintMask } from '../RoomGlass.js';
import { shadeSelfProp } from '../ShadeField.js';
import { createAgentAtlasCanvas, packGpuAgentFrameAtlas } from './GpuAgentAtlas.js';
import {
    validGpuRecord, assignGpuRecordV9Fields, normalizeGpuRecord, GPU_RECORD_FLAGS, materialClassId,
    isDaytimeHighEnergyBuilding, effectBudgetMode, setAttentionLightFocus, DAYLIGHT_PASSIVE_CORE_SCALE,
} from './GpuWorldPolicy.js';
export { packGpuAgentFrameAtlas } from './GpuAgentAtlas.js';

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
    if (!renderer) return { scene: [], agents: [] };
    const pools = renderer._gpuScenePools ||= [{ scene: [], agents: [] }, { scene: [], agents: [] }, { scene: [], agents: [] }];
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
    // Work from the final texels (multiple planes can address one cell).
    // The inclusive ray loop can reach a cell from any of these flat anchors.
    const [minHeight, maxHeight] = registry.heightRange || [];
    const occupancy = new Uint32Array(8);
    if (!sceneOptions.terrainMask || MAP_SIZE !== 40 || !Number.isFinite(minHeight) || !Number.isFinite(maxHeight)
        || minHeight < -1 || minHeight > 0 || maxHeight < 0 || maxHeight > 64) {
        occupancy.fill(0xffffffff);
    } else {
        const low = Math.floor(minHeight / 32);
        const high = Math.ceil(maxHeight / 32);
        for (let cell = 0; cell < MAP_SIZE * MAP_SIZE; cell++) {
            if (!data[cell * 4 + 3]) continue;
            const i = cell % MAP_SIZE;
            const j = Math.floor(cell / MAP_SIZE);
            for (let y = Math.max(0, j - high); y <= Math.min(39, j - low); y++) {
                for (let x = Math.max(0, i - high); x <= Math.min(39, i - low); x++) {
                    const bit = Math.floor(x * 16 / 40) + 16 * Math.floor(y * 16 / 40);
                    occupancy[bit >>> 5] |= 1 << (bit & 31);
                }
            }
        }
    }
    const texture = { width: MAP_SIZE, height: MAP_SIZE, format: 'rgba8', revision: registry.revision,
        data, occupancy, minHeight, maxHeight };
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
function emitBuildingShadow(renderer, drawable, sequence, frameCtx, records, column = drawable?.column) {
    if (drawable?.kind === 'building-front') return;
    if (drawable?.kind === 'building-column' && (column?.index || 0) > 0) return;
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
    const materialName = gpuMaterialNameForBuilding(buildingType, drawable.entry);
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

// Under per-pixel surface depth the painter columns decide nothing: every layer
// reads its height from the building's page (or stands on the shared footprint
// foot), and none has a see-through texel off the opaque base. The building's
// first visible column then emits each layer whole and the rest emit nothing.
// Parts stay cut to the columns: their foot, which lights them and stands in
// where the page has no height, is each column's own painter line.
function emitBuildingRecords(renderer, drawable, sequence, frameCtx, records) {
    const bctx = buildingFrameContext(renderer, drawable, frameCtx);
    if (!bctx) return false;
    const { id, dims, ax, ay, atlasFrame, atlasAlbedo, useAtlas } = bctx;
    const unsliced = Boolean(frameCtx.wholeBuildings && bctx.surfaceDepth && drawable.kind === 'building-column');
    if (unsliced) {
        if (frameCtx.wholeBuildings.has(drawable.building)) return false;
        frameCtx.wholeBuildings.add(drawable.building);
    }
    const col = drawable.kind === 'building-column' && !unsliced ? drawable.column : null;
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
    const recordId = col ? `${id}:column:${col.index}` : unsliced ? `${id}:building` : `${id}:${drawable.kind}`;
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
    emitBuildingShadow(renderer, drawable, sequence, frameCtx, records, col);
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
    if (unsliced) emitWholeBuildingParts(frameCtx, renderer, drawable, record, sequence, records);
    else emitBuildingPartRecords(frameCtx, renderer, drawable, record, sequence, records);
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
    for (let index = 0; index < draws.length; index++) {
        const d = draws[index];
        const channels = buildings.partChannelsFor?.(drawable.entry, d) || null;
        records.push(buildingPartRecord(frameCtx, base, d, channels, `${base.id}:part:${d.name}`, sequence + (index + 2) / 1000));
    }
}

// The parts of a building whose other layers draw whole: the same slices the
// columns would emit, foot included, but part by part, so each part's slices
// sit together and share one batch.
function emitWholeBuildingParts(frameCtx, renderer, drawable, base, sequence, records) {
    const buildings = renderer?.buildingRenderer;
    if (!buildings?.partDrawsFor || !drawable?.entry?.layers) return;
    const scratch = renderer._gpuPartDrawScratch || (renderer._gpuPartDrawScratch = []);
    const draws = buildings.partDrawsFor(drawable.entry, drawable.building, drawable.wx, drawable.wy, 'whole', null, scratch, null);
    if (!draws.length) return;
    const columns = buildingColumns(frameCtx, drawable.building);
    const entryId = drawable.entry.id;
    for (let index = 0; index < draws.length; index++) {
        const d = draws[index];
        const channels = buildings.partChannelsFor?.(drawable.entry, d) || null;
        for (let at = 0; at < columns.length; at++) {
            const col = (columns[at].payload || columns[at]).column;
            const start = Math.max(0, col.sx - d.localLeft);
            const end = Math.min(d.frameW, col.sx + col.sw - d.localLeft);
            if (end <= start) continue;
            const part = buildingPartRecord(frameCtx, base, d, channels,
                `${entryId}:column:${col.index}:part:${d.name}`, sequence + (index + 2) / 1000);
            part.sx = d.sx + start;
            part.x = d.x + start;
            part.sw = part.width = end - start;
            part.footY = columns[at].sortY;
            records.push(part);
        }
    }
}

// This frame's column drawables of one building, in painter order. The first
// caller of a frame sorts every column into its building's list, so the frame
// reads the drawables once however many buildings draw whole.
function buildingColumns(frameCtx, building) {
    const { columnsByBuilding: map, drawables } = frameCtx;
    if (!frameCtx.columnsGrouped) {
        frameCtx.columnsGrouped = true;
        for (const [key, list] of map) {
            // A building with no columns last frame has left the scene.
            if (list.length) list.length = 0;
            else map.delete(key);
        }
        for (let index = 0; index < drawables.length; index++) {
            const item = drawables[index];
            if (item?.kind !== 'building-column') continue;
            const owner = (item.payload || item).building;
            let list = map.get(owner);
            if (!list) map.set(owner, list = []);
            list.push(item);
        }
    }
    return map.get(building);
}

function buildingPartRecord(frameCtx, base, d, channels, id, sequence) {
    const rawPartGate = d.emissiveGate ?? (d.fixture ? 1 : base.emissiveGate);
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
    part.daytimeEmitter = Boolean(base.daytimeEmitter && !d.ember && rawPartGate > 0.01);
    part.paletteRamp = base.paletteRamp;
    part.occluder = base.occluder;
    part.landmarkId = base.landmarkId;
    part.textureRevision = d.textureRevision || d.textureKey;
    part.sidecarRevision = channels?.key || d.textureKey;
    part.sequence = sequence;
    part.sourceKind = 'individual';
    return part;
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

// One pooled copy of a body or body-mark record. Every field its producers
// (AgentGpuOverlayRenderer, AgentSprite, AgentLayerRecords, CodexEquipmentRenderer)
// set, or a later stage writes (depth, atlas, palette, mirror), is assigned on
// every use, so a slot keeps one shape and nothing of its last occupant.
function agentRecord(frameCtx, from) {
    const index = frameCtx.agentsUsed++;
    const record = frameCtx.agentPool[index] ||= {};
    record.id = from.id;
    record.stableKey = from.stableKey;
    record.textureKey = from.textureKey;
    record.sidecarKey = from.sidecarKey;
    record.sourceKind = from.sourceKind;
    record.source = from.source;
    record.materialSource = from.materialSource;
    record.emissiveSource = from.emissiveSource;
    record.occluderSource = from.occluderSource;
    record.sourceWidth = from.sourceWidth;
    record.sourceHeight = from.sourceHeight;
    record.sx = from.sx;
    record.sy = from.sy;
    record.sw = from.sw;
    record.sh = from.sh;
    record.x = from.x;
    record.y = from.y;
    record.width = from.width;
    record.height = from.height;
    record.flipX = from.flipX;
    record.alpha = from.alpha;
    record.blend = from.blend;
    record.material = from.material;
    record.elevation = from.elevation;
    record.emissive = from.emissive;
    record.emissiveGate = from.emissiveGate;
    record.daytimeEmitter = from.daytimeEmitter;
    record.occluder = from.occluder;
    record.textureRevision = from.textureRevision;
    record.sidecarRevision = from.sidecarRevision;
    record.materialRevision = from.materialRevision;
    record.emissiveRevision = from.emissiveRevision;
    record.textureUpdates = from.textureUpdates;
    record.materialTextureUpdates = from.materialTextureUpdates;
    record.emissiveTextureUpdates = from.emissiveTextureUpdates;
    record.channelRect = from.channelRect;
    record.channelRevision = from.channelRevision;
    record.pageable = from.pageable;
    record.packedGeometry = from.packedGeometry;
    record.surfaceCode = from.surfaceCode;
    record.shadeExempt = from.shadeExempt;
    record.sunSelf = from.sunSelf;
    record.fatOptOut = from.fatOptOut;
    record.flags = from.flags;
    record.depthSortY = from.depthSortY;
    record.writesDepth = from.writesDepth;
    record.supportH = from.supportH;
    record.sublayerRank = from.sublayerRank;
    record.footY = from.footY;
    record.frontCornerX = from.frontCornerX;
    record.frontCornerY = from.frontCornerY;
    record.ownerSlot = from.ownerSlot;
    record.landmarkId = from.landmarkId;
    record.paletteRamp = from.paletteRamp;
    record.sharedLayer = from.sharedLayer;
    record.paletteIdentity = from.paletteIdentity;
    record.recolorIndex = from.recolorIndex;
    record.recolorRow = from.recolorRow;
    record.variant = from.variant;
    record.meta = from.meta;
    record.mirrorSource = from.mirrorSource;
    record.mirrorFootY = from.mirrorFootY;
    record.layer = from.layer;
    record.poseKey = from.poseKey;
    record.urgentPose = from.urgentPose;
    record.walkStrip = from.walkStrip;
    record.contentTopY = from.contentTopY;
    record.frameGeometry = from.frameGeometry;
    record.sequence = from.sequence;
    return record;
}

function emitAgentRecords(drawable, sequence, frameCtx, records) {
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
    // Keep the producer's own record separate. Atlas packing mutates
    // the copy and reflections clone it before either backend normalizes it.
    const count = multiple ? direct.length : 1;
    for (let index = 0; index < count; index++) {
        const record = agentRecord(frameCtx, multiple ? direct[index] : direct);
        record.id ||= `agent:${sprite.agent?.id || sequence}:${index}`;
        record.stableKey ||= sprite.agent?.id || `agent:${sequence}`;
        record.textureKey ||= `agent:${sprite._spriteProfileKey || sprite.agent?.id || sequence}`;
        record.material ??= materialClassId(gpuMaterialNameForProvider(sprite.agent?.provider));
        record.elevation ??= 0.52;
        record.occluder ??= 0.58;
        record.supportH = supportH;
        record.sublayerRank = 7;
        record.footY ??= footY;
        record.frontCornerX ??= axisX;
        record.ownerSlot ??= ownerSlot;
        record.sequence = sequence + index / 100;
        records.push(record);
    }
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

// `surfaceDepthReady`: the frame will test per-pixel surface depth, so buildings
// may draw whole. `renderer._gpuUnslicedBuildings` says whether any did.
export function buildGpuWorldRecords(renderer, { drawables = [], surfaceDepthReady = false } = {}) {
    const decision = decideAtlasCategories(renderer, drawables);
    if (renderer) renderer._gpuAtlasDecision = decision;
    setAttentionLightFocus(renderer?.selectedAgent?.id);
    const records = renderer?._gpuWorldRecordScratch || [];
    records.length = 0;
    const frontier = Boolean(renderer?.gpuWorld?.frontierEnabled);
    const buildingCache = renderer ? (renderer._gpuBuildingFrameCache ||= new Map()) : new Map();
    buildingCache.clear();
    let buildingById = null;
    const wholeBuildings = frontier && surfaceDepthReady && sceneOptions.unslicedBuildings
        ? (renderer._gpuWholeBuildings ||= new Set()) : null;
    wholeBuildings?.clear();
    const pools = beginScenePool(renderer);
    const frameCtx = {
        pool: pools.scene,
        used: 0,
        agentPool: pools.agents,
        agentsUsed: 0,
        frontier,
        hasCast: false,
        cast: null,
        buildings: buildingCache,
        drawables: drawables || [],
        wholeBuildings,
        columnsByBuilding: wholeBuildings && (renderer._gpuBuildingColumns ||= new Map()),
        columnsGrouped: false,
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
        const zoom = camera.zoom;
        const scale = renderer._semanticGroundScale || cue.width / (renderer._semanticGroundViewport?.width || cue.width);
        // Painted bounds describe visible ink. Dirty updates also include erasures
        // and remain attached to the full texture even on a held submission.
        const painted = sceneOptions.semanticRects ? renderer._semanticGroundRects : null;
        // A scaled FX view can put a pixel centre exactly on a cue texel edge
        // (even zooms). The nearest texel then depends on the quad's own
        // interpolation, so ink there keeps the one full quad, already small
        // at 1 / zoom. Native centres never meet an edge and take the crops.
        const rects = painted?.length && renderer.gpuWorld?.fxView ? null : painted;
        for (let index = 0; index < (rects?.length ?? 1); index++) {
            const rect = rects?.[index];
            const sx = rect?.x0 ?? 0;
            const sy = rect?.y0 ?? 0;
            const sw = (rect?.x1 ?? cue.width) - sx;
            const sh = (rect?.y1 ?? cue.height) - sy;
            records.push(finalizeSceneRecord({
                id: 'ground:semantics',
                stableKey: rect ? `ground:semantics:${index}` : 'ground:semantics',
                textureKey: 'ground:semantics',
                sidecarKey: '',
                source: cue,
                sourceWidth: cue.width,
                sourceHeight: cue.height,
                sx, sy, sw, sh,
                x: (sx / scale - camera.renderOffsetX) / zoom,
                y: (sy / scale - camera.renderOffsetY) / zoom,
                width: sw / (scale * zoom),
                height: sh / (scale * zoom),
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
            emitAgentRecords(drawable, sequence, frameCtx, records);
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
    frameCtx.agentPool.length = frameCtx.agentsUsed;
    if (renderer) renderer._gpuUnslicedBuildings = Boolean(wholeBuildings?.size);
    wholeBuildings?.clear();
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

export function gpuMaterialNameForBuilding(type, entry = null) {
    const materialMeta = entry?.material || entry?.gpuMaterial || null;
    return materialMeta?.class
        || entry?.materialClass
        || getBuildingMaterial(type)?.materialClass
        || 'stone';
}

export function gpuMaterialNameForProp(sprite) {
    return materialForProp(sprite);
}
