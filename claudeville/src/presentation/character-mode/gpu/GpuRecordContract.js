import { finite } from '../../../domain/utils/ColorMath.js';
import { MATERIAL_CLASS_IDS, materialClassId as registryMaterialClassId } from '../MaterialRegistry.js';

// Compatibility aliases stay public for focused renderer tests, while the
// manifest/tooling registry is the single numeric authority.
export const GPU_MATERIAL_CLASSES = Object.freeze({
    ...MATERIAL_CLASS_IDS,
    default: MATERIAL_CLASS_IDS.unlit,
    rune: MATERIAL_CLASS_IDS['glass-rune'],
});

export function materialClassId(value) {
    if (Number.isFinite(Number(value))) {
        return Math.max(0, Math.min(255, Math.round(Number(value))));
    }
    return registryMaterialClassId(value);
}

// V9 — the GPU record contract (docs/material-channel-contract.md, "V9 GPU
// record layout"). Flag bits ride instance loc3.w. Bits 4 and 5 are reserved
// by name so 2.3's surface code and B.2's packed geometry cannot collide.
export const GPU_RECORD_FLAGS = Object.freeze(Object.defineProperty({
    writesDepth: 1,
    reflect: 2,
    fatOptOut: 4,
    screenSpace: 8,
    surfaceCode: 16,
    packedGeometry: 32,
    // 3.8 — an upright prop that turns round a vertical axis (a Harbor hull:
    // frontCornerX is its pivot x, footY its waterline): the light loop gives
    // it the body's wrap response without any ownerSlot attention.
    receiverAxis: 64,
    // B.3 — a ground-cue dot run (GroundCueRecords): loc1 carries the run's
    // packed integer payload instead of UVs, and the vertex stage expands it
    // into one quad per dot on the cue atlas's swatch texel.
    cueRun: 128,
    // 2.9 — a building or tree ground cast (GpuSceneBuilder): over painted
    // water (3.6 coast flag `water`, not `covered`) the scene fragment holds
    // it to RakingLight.GROUND_CAST_WATER_SHARE and breaks it by the ripple rows.
    groundCast: 256,
    // Wave 10 S5 — a T1 attention-mark record's §7.1 role 2 (action-needed:
    // status cell, notch status rows, beacon, edge arrow). Mark records are
    // `screenSpace`; the rest of a mark (rim, text cell, leader) is role 0.
    actionMark: 512,
    // LA-7 — a sea-fret fog-bank record (`ground:fog`): its own alpha is the
    // banks' share over land; over painted water and the open sea the scene
    // fragment keeps the tile's full alpha (`seaFretAlpha`).
    seaFret: 1024,
    // SD-2 — a record the shade field already holds (gpu/SunShade.js): a
    // ground stamp of the sun's own shade (a villager's trail) is hidden
    // wherever the field shades the ground, and an upright prop standing in
    // its own mass (PROP_MASSING) takes no shade from it. (2048 is the 2.8
    // lamp-shadow twin's.)
    sunSelf: 4096,
    // SD-2 — a record the sun's shade never dims (gpu/SunShade.js): the body
    // of an action-needed villager (and what lies on it) and a petitioner's
    // floor candle. Attention loses nothing in shade.
    shadeExempt: 8192,
    recolorIndex: 16384,
    faceGrade: 32768,
    goldenRim: 65536,
    reliefMaterial: 131072,
    surfacePage: 262144,
    mirrorSource: 524288,
    shaftReceiver: 1048576,
    surfaceRelative: 2097152,
}, 'faceKeyed', { get() { return this.faceGrade; } })); // Earlier record producers use this spelling.

// V9 / 0.6 — painter's depth. A record's or particle's painter `sortY` is
// clamped to [GPU_DEPTH_SORT_Y_MIN, GPU_DEPTH_SORT_Y_MIN + 65535/8] world px
// and quantized to 1/8 px: exactly the 65,536 steps of the DEPTH_COMPONENT16
// attachment, so a particle and the record it shares a sortY with store the
// same depth and LEQUAL keeps the particle visible over its own owner. Key 0
// is the cleared far plane (terrain, haze, ground and cue records carry it
// and never write); a nearer sortY is a larger key. Shaders write
// `depth = 1 - key / 65535`. A raw `1 - sortY / 4096` would leave [0, 1] for
// split back halves at negative sortY (StaticPropDrawables.propBackSortY).
export const GPU_DEPTH_SORT_Y_MIN = -2048;
export const GPU_DEPTH_KEY_STEPS_PER_PX = 8;
export const GPU_DEPTH_KEY_MAX = 65535;

export function gpuDepthKey(sortY) {
    const value = sortY == null ? Number.NaN : Number(sortY);
    if (Number.isNaN(value)) return 0;
    const key = Math.round((value - GPU_DEPTH_SORT_Y_MIN) * GPU_DEPTH_KEY_STEPS_PER_PX);
    return key <= 0 ? 0 : key >= GPU_DEPTH_KEY_MAX ? GPU_DEPTH_KEY_MAX : key;
}

// 0.6 — one GPU particle instance (ParticleSystem.packGpuInstances writes it,
// GpuWorldRenderer draws it in one instanced call):
//   bytes  0-15  FLOAT  x4  left, top, width, height (whole world texels)
//   bytes 16-19  UBYTE  x4  straight RGBA, normalized
//   bytes 20-23  UBYTE  x4  shape, flags, motif index, 0 (integer)
//   bytes 24-25  USHORT     painter depth key (`gpuDepthKey` of its sortY)
//   bytes 26-27  USHORT     0
// `graded` particles are matter and take the C2 grade in the shader; `emits`
// particles are light and feed bloom. A particle with neither (a pre-graded
// night smoke tone, a fire-lit smoke underside) keeps its colour unlit.
export const GPU_PARTICLE_INSTANCE_BYTES = 28;
export const GPU_PARTICLE_SHAPES = Object.freeze({ rect: 0, blob: 1, wings: 2, motif: 3, smoke: 4 });
// 6.4 — a smoke puff's lit and shade rims, per channel, from its body tone:
// body #a9aeb8 → lit #d3d6dc, shade #787c86 (ParticleSystem `drawSmokePuff`
// derives the same tones for Canvas).
export const SMOKE_PUFF_LIT_GAIN = Object.freeze([211 / 169, 214 / 174, 220 / 184]);
export const SMOKE_PUFF_SHADE_GAIN = Object.freeze([120 / 169, 124 / 174, 134 / 184]);
export const GPU_PARTICLE_FLAGS = Object.freeze({ graded: 1, emits: 2 });
// Event-shape motifs are 8x8 masks stacked vertically in one R8 texture.
export const GPU_PARTICLE_MOTIF_SIZE = 8;

function uint16Field(value) {
    const number = Math.round(finite(value, 0));
    return number <= 0 ? 0 : number >= 65535 ? 65535 : number;
}

// Writes every V9 field onto `target` (a normalized record or a producer's
// own prenormalized record). `writesDepth` is the writer's per-kind opt-in
// (opaque sprite kinds); soft alpha and additive blending never write, so a
// departed body at 0.58 or an archive fade cannot hide particles behind it.
// Receiver geometry is integer world px: `footY` defaults to the painter sortY
// (the drawable's ground line), -1 = ground self; `frontCornerY` -1 = none.
export function assignGpuRecordV9Fields(target, record, alpha, blend) {
    const depthSortY = record.depthSortY == null ? Number.NaN : Number(record.depthSortY);
    const hasDepth = !Number.isNaN(depthSortY);
    const writesDepth = hasDepth && record.writesDepth === true && alpha >= 1 && blend === 'normal';
    target.depthSortY = hasDepth ? depthSortY : null;
    target.depthKey = hasDepth ? gpuDepthKey(depthSortY) : 0;
    target.writesDepth = writesDepth;
    target.flags = (writesDepth ? GPU_RECORD_FLAGS.writesDepth : 0)
        | (record.reflect === true ? GPU_RECORD_FLAGS.reflect : 0)
        | (record.fatOptOut === true ? GPU_RECORD_FLAGS.fatOptOut : 0)
        | (record.screenSpace === true ? GPU_RECORD_FLAGS.screenSpace : 0)
        | (record.surfaceCode === true ? GPU_RECORD_FLAGS.surfaceCode : 0)
        | (record.packedGeometry === true ? GPU_RECORD_FLAGS.packedGeometry : 0)
        | (record.receiverAxis === true ? GPU_RECORD_FLAGS.receiverAxis : 0)
        | (record.groundCast === true ? GPU_RECORD_FLAGS.groundCast : 0)
        | (record.seaFret === true ? GPU_RECORD_FLAGS.seaFret : 0)
        | (record.sunSelf === true ? GPU_RECORD_FLAGS.sunSelf : 0)
        | (record.shadeExempt === true ? GPU_RECORD_FLAGS.shadeExempt : 0)
        | ((record.flags || 0) & 0x3fc000)
        | (record.recolorIndex === true ? GPU_RECORD_FLAGS.recolorIndex : 0)
        | ((record.faceKeyed === true || record.faceGrade === true) ? GPU_RECORD_FLAGS.faceKeyed : 0)
        | (record.goldenRim === true ? GPU_RECORD_FLAGS.goldenRim : 0)
        | (record.reliefMaterial === true ? GPU_RECORD_FLAGS.reliefMaterial : 0)
        | (record.surfacePage === true ? GPU_RECORD_FLAGS.surfacePage : 0)
        | (record.mirrorSource === true ? GPU_RECORD_FLAGS.mirrorSource : 0)
        | (record.shaftReceiver === true ? GPU_RECORD_FLAGS.shaftReceiver : 0)
        | (record.surfaceRelative === true ? GPU_RECORD_FLAGS.surfaceRelative : 0);
    target.footY = finite(record.footY, Number.isFinite(depthSortY) ? depthSortY : -1);
    target.frontCornerX = finite(record.frontCornerX, 0);
    target.frontCornerY = finite(record.frontCornerY, -1);
    target.ownerSlot = uint16Field(record.ownerSlot);
    target.landmarkId = uint16Field(record.landmarkId);
    target.paletteRamp = Boolean(record.paletteRamp);
    const indexed = (target.flags & GPU_RECORD_FLAGS.recolorIndex) !== 0;
    target.recolorRow = indexed ? uint16Field(record.recolorRow) : 0;
    target.meta = indexed ? Math.min(11, uint16Field(record.variant ?? record.meta)) : uint16Field(record.alpenglowRow ?? record.meta);
    return target;
}

export function normalizeGpuRecord(record = {}, sequence = 0, target = null, submissionOnly = false) {
    const source = record.source || record.image || null;
    const sourceWidth = Math.max(1, finite(record.sourceWidth, source?.width || 1));
    const sourceHeight = Math.max(1, finite(record.sourceHeight, source?.height || 1));
    const sx = finite(record.sx, 0);
    const sy = finite(record.sy, 0);
    const sw = Math.max(0, finite(record.sw, sourceWidth));
    const sh = Math.max(0, finite(record.sh, sourceHeight));
    const width = Math.max(0, finite(record.width ?? record.w, sw));
    const height = Math.max(0, finite(record.height ?? record.h, sh));
    const alpha = Math.max(0, Math.min(1, finite(record.alpha, 1)));
    const elevation = Math.max(0, Math.min(1, finite(record.elevation, 0)));
    const emissive = Math.max(0, Math.min(2, finite(record.emissive, 0)));
    const occluder = Math.max(0, Math.min(1, finite(record.occluder, 0)));
    const blend = record.blend === 'add' ? 'add' : 'normal';
    const textureKey = String(record.textureKey || record.stableKey || record.id || `texture:${sequence}`);
    const sidecarKey = String(record.sidecarKey || record.materialSidecarKey || '');
    const normalized = target || { ...record };
    // The WebGPU staging scratch needs only the fields below and the id
    // (terrain dispatch). Copying arbitrary sprite metadata into it both
    // changes its shape and retains the previous occupant's optional fields.
    if (submissionOnly) normalized.id = record.id;
    else if (target && target !== record) Object.assign(normalized, record);
    normalized.source = source;
    normalized.materialSource = record.materialSource || record.sidecar || null;
    normalized.emissiveSource = record.emissiveSource || null;
    normalized.occluderSource = record.occluderSource || null;
    normalized.occluderTextureUpdates = record.occluderTextureUpdates || null;
    normalized.textureKey = textureKey;
    normalized.sidecarKey = sidecarKey;
    normalized.surfaceKey = record.surfaceKey;
    normalized.sublayerRank = record.sublayerRank;
    normalized.surfaceOffset = record.surfaceOffset;
    normalized.supportH = finite(record.supportH, 0);
    normalized.terrainPlanes = record.terrainPlanes;
    normalized.surfaceSource = record.surfaceSource;
    normalized.sourceWidth = sourceWidth;
    normalized.sourceHeight = sourceHeight;
    normalized.sx = sx;
    normalized.sy = sy;
    normalized.sw = sw;
    normalized.sh = sh;
    normalized.x = finite(record.x);
    normalized.y = finite(record.y);
    normalized.width = width;
    normalized.height = height;
    normalized.alpha = alpha;
    normalized.elevation = elevation;
    normalized.emissive = emissive;
    normalized.emissiveGate = Math.max(0, Math.min(1, finite(record.emissiveGate, 1)));
    normalized.daytimeEmitter = record.daytimeEmitter === true;
    normalized.occluder = occluder;
    normalized.material = materialClassId(record.material ?? record.materialId);
    normalized.blend = blend;
    normalized.sequence = finite(record.sequence, sequence);
    // B.1b — written every time: a reused scratch record must not keep a
    // previous occupant's opt-out.
    normalized.pageable = record.pageable !== false;
    normalized.textureRevision = record.textureRevision ?? null;
    normalized.sidecarRevision = record.sidecarRevision ?? null;
    // FP-6 — the agent atlas's per-channel revisions; reset like every field,
    // so a scratch record's next occupant never inherits them.
    normalized.materialRevision = record.materialRevision ?? null;
    normalized.emissiveRevision = record.emissiveRevision ?? null;
    normalized.textureUpdates = record.textureUpdates ?? null;
    normalized.materialTextureUpdates = record.materialTextureUpdates ?? null;
    normalized.emissiveTextureUpdates = record.emissiveTextureUpdates ?? null;
    return assignGpuRecordV9Fields(normalized, record, alpha, blend);
}

export function validGpuRecord(record) {
    return Boolean(
        record?.source
        && record.sw > 0
        && record.sh > 0
        && record.width > 0
        && record.height > 0
        && Number.isFinite(record.x)
        && Number.isFinite(record.y),
    );
}

// B.1b — a record may live on the albedo texture-array page when it has no
// sidecar (material, emissive, occluder), is not screen-space nor opted out
// (`pageable: false`: a screen-sized field such as the ground haze, fog or
// the semantic cue layer), and samples a whole-source rect of a source no
// larger than `limit` texels a side (a page layer less its gutter). The
// renderer's pager decides whether it fits.
export function gpuRecordPageable(record, limit) {
    if (record.materialSource || record.emissiveSource || record.occluderSource || record.sidecarKey
        || record.pageable === false || (record.flags & GPU_RECORD_FLAGS.screenSpace)) return false;
    const source = record.source;
    if (!source || source.gpuResident === true) return false;
    const width = record.sourceWidth;
    const height = record.sourceHeight;
    return width === source.width && height === source.height
        && width <= limit && height <= limit
        && record.sx >= 0 && record.sy >= 0
        && record.sx + record.sw <= width && record.sy + record.sh <= height;
}

// Only diagnostics read the printable key. In particular a scrolling scene
// can replace every batch slot without formatting any strings.
class SceneBatch {
    records = [];

    get key() {
        return `${this.textureKey}|${this.sidecarKey}|${this.blend}|${this.writesDepth ? 'depth' : 'flat'}`;
    }
}

// A producer that emits many small records per frame (0.2 ground cues) may
// hand them over already normalized: `prenormalized: true` promises every
// field normalizeGpuRecord would write — the V9 fields of
// `assignGpuRecordV9Fields` included — is present, finite and in range, and
// that the record is valid. Those records skip the per-record copy and are
// batched as-is. 0.6 — `writesDepth` joins the batch key: one batch is drawn
// under one `depthMask`. B.1b — `pager(record)` (optional) places a normalized
// record on the albedo page and returns the page, writing `pageLayer`,
// `pageX`, `pageY` onto it, or returns null; paged records batch by page (any
// texture on it), everything else by texture and sidecars as before.
// Prenormalized records are never paged.
export function buildStableGpuBatches(records = [], batches = [], normalizedRecords = [], pager = null, pageInPlace = false) {
    let batchCount = 0;
    let recordCount = 0;
    let current = null;
    let first = null;
    for (let index = 0; index < records.length; index++) {
        const raw = records[index];
        let record;
        let page = null;
        if (raw?.prenormalized === true) {
            if (!raw.source) continue;
            record = raw;
        } else {
            if (pageInPlace && raw?.pageableNormalized === true) {
                record = raw;
                if (!record.source) continue;
            } else {
                const normalized = normalizedRecords[index] || (normalizedRecords[index] = {});
                record = normalizeGpuRecord(raw, index, normalized, pageInPlace);
                if (pageInPlace) record.pageX = record.pageY = undefined;
                if (!validGpuRecord(record)) continue;
            }
            record.pageLayer = -1;
            if (pager) page = pager(record);
        }
        if (!current || current.page !== page
            || (!page && (current.textureKey !== record.textureKey || current.source !== record.source
                || first.textureRevision !== record.textureRevision))
            || (record.materialSource && (first.materialRevision ?? first.sidecarRevision) !== (record.materialRevision ?? record.sidecarRevision))
            || (record.emissiveSource && (first.emissiveRevision ?? first.sidecarRevision) !== (record.emissiveRevision ?? record.sidecarRevision))
            || (record.occluderSource && first.sidecarRevision !== record.sidecarRevision)
            || current.sidecarKey !== record.sidecarKey
            || first.surfaceSource !== record.surfaceSource
            // Both missing and explicit zero write rank zero in BatchUniforms.
            || (first.sublayerRank ?? 0) !== (record.sublayerRank ?? 0)
            || (first.supportH ?? 0) !== (record.supportH ?? 0)
            || (record.surfaceSource && (first.surfaceOffset?.[0] !== record.surfaceOffset?.[0]
                || first.surfaceOffset?.[1] !== record.surfaceOffset?.[1]))
            || current.blend !== record.blend
            || current.writesDepth !== record.writesDepth
            || current.materialSource !== record.materialSource
            || current.emissiveSource !== record.emissiveSource
            || current.occluderSource !== record.occluderSource) {
            if (current && current.records.length !== recordCount) current.records.length = recordCount;
            current = batches[batchCount] || (batches[batchCount] = new SceneBatch());
            recordCount = 0;
            const textureKey = page ? page.key : record.textureKey;
            current.page = page;
            current.writesDepth = record.writesDepth;
            current.source = page ? null : record.source;
            current.materialSource = record.materialSource;
            current.emissiveSource = record.emissiveSource;
            current.occluderSource = record.occluderSource;
            current.textureKey = textureKey;
            current.sidecarKey = record.sidecarKey;
            current.blend = record.blend;
            current.first = 0;
            current.count = 0;

            current.albedoSize = null;
            first = record;
            batchCount++;
        }
        // Overwrite rather than emptying the array, retaining its backing store.
        current.records[recordCount++] = record;
    }
    if (current && current.records.length !== recordCount) current.records.length = recordCount;
    batches.length = batchCount;
    normalizedRecords.length = records.length;
    return batches;
}
