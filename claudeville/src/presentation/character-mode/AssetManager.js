// AssetManager loads sprites declared in manifest.yaml, decodes them into
// HTMLImageElements plus interaction-only alpha masks/outlines, and exposes lookup by id.

import {
    MATERIAL_CHANNELS,
    companionPathFor,
    defaultChannelPixel,
    materialDebugDescriptor,
    normalizeAtlasFrame,
    normalizeMaterialMetadata,
} from './MaterialRegistry.js';
import {
    RESOURCE_OWNERSHIP,
    registerRendererResourceEstimateProvider,
    shouldEvictAtHighWater,
    unpinnedCacheKeys,
} from './CanvasBudget.js';
import { getBuildingVisual } from './BuildingVisualRegistry.js';

export const PLACEHOLDER_PATH = 'assets/sprites/_placeholder/checker-64.png';
const OUTLINE_COLOR = '#f2d36b';
const ALPHA_THRESHOLD = 16;
const OPTIONAL_SIDECAR_HIGH_WATER_ESTIMATE_BYTES = 192 * 1024 * 1024;
const STRIP_ALBEDO_BUDGET = 160 * 1024 * 1024;
const STRIP_GROUP_BUDGET = 128 * 1024 * 1024;
const STRIP_REFUSAL_COOLDOWN_MS = 1500;
const MAX_CONCURRENT_DECODES = 4;
// Lower runs first. Selected and urgent models move up one class.
const DECODE_PRIORITY = Object.freeze({ BASE: 1, SIDECAR: 2, STRIP: 3 });
const SIDECAR_SWEEP_MS = 30_000;
const SIDECAR_PRESSURE_SWEEP_MS = 5000;
const DERIVED_ART_SLICE_MS = 2;
const AGENT_CELL_DIRECTIONS = Object.freeze(['s', 'se', 'e', 'ne', 'n', 'nw', 'w', 'sw']);
const WALK_ROWS = 6;
const CHARACTER_RETRY_BASE_MS = 5_000;
const CHARACTER_RETRY_MAX_MS = 60_000;
const AUXILIARY_SIDECAR_CHANNELS = Object.freeze(['surface', 'underside']);

function auxiliarySidecarPathFor(entry, channel, albedoPath) {
    if (!entry || !albedoPath) return null;
    if (channel === 'surface') {
        if (typeof entry.surfaceSidecar === 'string') return entry.surfaceSidecar;
        return entry.surfaceSidecar === true
            ? String(albedoPath).replace(/\.png(?=($|\?))/, '.surface.png')
            : null;
    }
    if (channel === 'underside') {
        if (typeof entry.undersideSidecar === 'string') return entry.undersideSidecar;
        if (entry.undersideSidecar !== true) return null;
        const path = String(albedoPath);
        return /(?:^|\/)base\.png$/.test(path.split('?', 1)[0])
            ? path.replace(/base\.png(?=$|\?)/, 'underside.png') : null;
    }
    return null;
}

function sidecarPathForEntry(entry, channel, albedoPath) {
    return companionPathFor(entry, channel, albedoPath)
        || auxiliarySidecarPathFor(entry, channel, albedoPath);
}
let assetManagerResourceSequence = 0;
let derivedArtJobSequence = 0;

export const DERIVED_ART_PRIORITY = Object.freeze({
    SELECTED_WAITING_ERROR: 0,
    ONSCREEN_LANDMARK: 1,
    BACKGROUND_PROFILE: 2,
});

function materialChannelCacheKey(assetVersion, atlasKey, frameKey) {
    return `${String(assetVersion || '')}::${String(atlasKey || '')}::${String(frameKey || '')}`;
}

export function resolveMaterialChannelSources({ sidecar = {}, atlas = {} } = {}) {
    const pick = (channel) => {
        if (sidecar?.[channel]) return { source: sidecar[channel], origin: 'sidecar' };
        if (atlas?.[channel]) return { source: atlas[channel], origin: 'atlas' };
        return {
            source: null,
            origin: 'fallback',
            pixel: defaultChannelPixel(channel),
        };
    };
    const material = pick('material');
    const emissive = pick('emissive');
    const occluder = pick('occluder');
    const origin = [material, emissive, occluder].some((entry) => entry.origin === 'sidecar')
        ? 'sidecar'
        : [material, emissive, occluder].some((entry) => entry.origin === 'atlas')
            ? 'atlas'
            : 'fallback';
    return {
        origin,
        material: material.source,
        emissive: emissive.source,
        occluder: occluder.source,
        channels: Object.freeze({ material, emissive, occluder }),
        pixels: Object.freeze({
            material: material.pixel || defaultChannelPixel('material'),
            emissive: emissive.pixel || defaultChannelPixel('emissive'),
            occluder: occluder.pixel || defaultChannelPixel('occluder'),
        }),
    };
}

export function agentFrameKeyFromCell(cell = {}, cellSize = 92) {
    const size = Math.max(1, Number(cell.sw) || Number(cellSize) || 92);
    const col = Math.floor((Number(cell.sx) || 0) / size);
    const row = Math.floor((Number(cell.sy) || 0) / size);
    const idle = row >= WALK_ROWS;
    const frame = idle ? row - WALK_ROWS : row;
    const dir = AGENT_CELL_DIRECTIONS[((col % 8) + 8) % 8] || 's';
    return `${idle ? 'idle' : 'walk'}/${dir}/${Math.max(0, frame)}`;
}

// C2 action strips live beside the base sheet and are addressed by the manifest
// `actionStrip.path`, which is sprites-root relative like every other
// manifest-implied path.
export function actionStripPathFor(meta) {
    const raw = typeof meta?.path === 'string' ? meta.path.trim() : '';
    if (!raw) return null;
    return `assets/sprites/${raw.replace(/^\/+/, '').replace(/^assets\/sprites\//, '')}`;
}

// Returns a reason string when the loaded strip cannot serve its declared
// groups, so the character stays strip-less instead of drawing wrong cells.
export function actionStripMismatch(meta, image) {
    const cell = Number(meta?.cell);
    if (!Number.isInteger(cell) || cell <= 0) return 'actionStrip.cell must be a positive integer';
    const columns = AGENT_CELL_DIRECTIONS.length;
    const width = Number(image?.width) || 0;
    const height = Number(image?.height) || 0;
    if (width !== columns * cell) return `width ${width} != ${columns * cell}`;
    if (height < cell || height % cell !== 0) return `height ${height} is not whole ${cell}px rows`;
    const rows = height / cell;
    const groups = meta?.groups;
    if (!groups || typeof groups !== 'object' || !Object.keys(groups).length) return 'actionStrip.groups is empty';
    for (const [name, group] of Object.entries(groups)) {
        const range = group?.rows;
        if (!Array.isArray(range) || range.length !== 2 || !range.every(Number.isInteger)
            || range[0] < 0 || range[1] < range[0] || range[1] >= rows) {
            return `groups.${name} rows must be an inclusive range inside 0–${rows - 1}`;
        }
    }
    return null;
}

export function atlasSourceRect(rect = {}, {
    split = false,
    front = false,
    horizonY = null,
} = {}) {
    const x = Math.max(0, Math.round(Number(rect.x) || 0));
    const y = Math.max(0, Math.round(Number(rect.y) || 0));
    const w = Math.max(1, Math.round(Number(rect.w ?? rect.width) || 1));
    const h = Math.max(1, Math.round(Number(rect.h ?? rect.height) || 1));
    if (!split) return { sx: x, sy: y, sw: w, sh: h };
    const horizon = Math.max(1, Math.min(Math.round(Number(horizonY)), h - 1));
    if (!Number.isFinite(horizon) || horizon <= 0) return { sx: x, sy: y, sw: w, sh: h };
    if (front) return { sx: x, sy: y + horizon, sw: w, sh: h - horizon };
    return { sx: x, sy: y, sw: w, sh: horizon };
}

export function shouldUseAtlasForCategory({
    atlasBytes = 0,
    individualBytes = 0,
    recordCount = 0,
    atlasResident = false,
} = {}) {
    const atlas = Math.max(0, Number(atlasBytes) || 0);
    const individual = Math.max(0, Number(individualBytes) || 0);
    const count = Math.max(0, Math.floor(Number(recordCount) || 0));
    if (count <= 0 || atlas <= 0) return false;
    if (atlasResident) return true;
    if (individual >= atlas) return true;
    return count >= 2;
}

export function derivedArtPriority(job = {}) {
    const status = String(job.status || '').toLowerCase();
    if (job.selected || status === 'waiting_on_user' || status === 'errored') {
        return DERIVED_ART_PRIORITY.SELECTED_WAITING_ERROR;
    }
    if (job.onScreen && (job.kind === 'landmark' || job.kind === 'building'
        || job.kind === 'prop' || job.kind === 'agent')) {
        return DERIVED_ART_PRIORITY.ONSCREEN_LANDMARK;
    }
    return DERIVED_ART_PRIORITY.BACKGROUND_PROFILE;
}

export function growTypedArray(TypedArray, buffer, needed, min = 32) {
    const want = Math.max(0, Math.floor(Number(needed) || 0));
    const length = buffer?.length || 0;
    if (buffer && length >= want) return buffer;
    let cap = Math.max(min, length || min);
    while (cap < want) cap *= 2;
    return new TypedArray(cap);
}

export function createDerivedArtQueue({
    sliceMs = DERIVED_ART_SLICE_MS,
    now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now()),
    scheduleIdle = null,
    scheduleTimeout = null,
} = {}) {
    const pending = new Map();
    let generation = 0;
    let idleHandle = null;
    let timeoutHandle = null;
    let pumping = false;

    const idle = scheduleIdle
        || (typeof requestIdleCallback === 'function'
            ? (fn) => requestIdleCallback(fn, { timeout: 16 })
            : null);
    const timeout = scheduleTimeout
        || ((fn) => setTimeout(fn, 0));
    const cancelIdle = typeof cancelIdleCallback === 'function' ? cancelIdleCallback : null;
    const cancelTimeout = typeof clearTimeout === 'function' ? clearTimeout : null;

    function clearSchedule() {
        if (idleHandle != null && cancelIdle) cancelIdle(idleHandle);
        if (timeoutHandle != null && cancelTimeout) cancelTimeout(timeoutHandle);
        idleHandle = null;
        timeoutHandle = null;
    }

    function schedule() {
        if (pumping || idleHandle != null || timeoutHandle != null || pending.size === 0) return;
        if (idle) {
            idleHandle = idle((deadline) => tick(deadline));
            return;
        }
        timeoutHandle = timeout(() => tick());
    }

    // Every tick makes progress: its first live job always runs. A tick the
    // browser forced by the idle timeout (`didTimeout`, `timeRemaining()` 0)
    // runs exactly that one job, so a busy frame pays for one build at most;
    // a real idle period keeps building until the slice or the deadline ends.
    // (Breaking before the first job starved the queue under constant load.)
    function tick(deadline) {
        idleHandle = null;
        timeoutHandle = null;
        pumping = true;
        const start = now();
        const jobs = [...pending.values()].sort((a, b) => (
            a.priority - b.priority || a.seq - b.seq
        ));
        let built = 0;
        for (const job of jobs) {
            if (built > 0) {
                if (now() - start >= sliceMs) break;
                if (deadline?.didTimeout) break;
                if (typeof deadline?.timeRemaining === 'function' && deadline.timeRemaining() <= 0) break;
            }
            pending.delete(job.key);
            if (job.generation !== generation) continue;
            built++;
            job.build?.();
        }
        pumping = false;
        if (pending.size) schedule();
    }

    return {
        enqueue(job = {}) {
            if (!job.key || typeof job.build !== 'function') return;
            const priority = Number.isFinite(job.priority) ? job.priority : derivedArtPriority(job);
            const existing = pending.get(job.key);
            if (existing) {
                if (priority < existing.priority) existing.priority = priority;
                existing.generation = job.generation ?? generation;
                existing.build = job.build;
                existing.status = job.status;
                existing.selected = job.selected;
                existing.onScreen = job.onScreen;
                existing.kind = job.kind;
                return;
            }
            pending.set(job.key, {
                ...job,
                priority,
                generation: job.generation ?? generation,
                seq: ++derivedArtJobSequence,
            });
            schedule();
        },
        cancel(key) {
            if (key) pending.delete(key);
        },
        cancelAll() {
            pending.clear();
            clearSchedule();
        },
        bumpGeneration() {
            generation += 1;
            pending.clear();
            clearSchedule();
            return generation;
        },
        get generation() { return generation; },
        get size() { return pending.size; },
        tick,
    };
}

// Bounds concurrent pixel decodes. Fetches stay parallel: they hold compressed
// bytes only, and queueing them slows a cold boot. A priority may be a function,
// read when a slot opens, so a model selected while it waits still moves ahead.
function createDecodeGate(limit = MAX_CONCURRENT_DECODES) {
    const queue = new Set();
    let active = 0;

    function pump() {
        while (active < limit && queue.size) {
            let next = null;
            let best = Infinity;
            for (const job of queue) {
                const priority = typeof job.priority === 'function' ? job.priority() : job.priority;
                if (next && priority >= best) continue;
                next = job;
                best = priority;
            }
            queue.delete(next);
            active++;
            next.start();
        }
    }

    return {
        enter(priority) {
            return new Promise(resolve => {
                queue.add({ priority, start: resolve });
                pump();
            });
        },
        leave() {
            active--;
            pump();
        },
        get active() { return active; },
        get queued() { return queue.size; },
    };
}

export class AssetManager {
    constructor(manifestPath = 'assets/sprites/manifest.yaml', options = {}) {
        if (manifestPath && typeof manifestPath === 'object') {
            options = manifestPath;
            manifestPath = options.manifestPath || 'assets/sprites/manifest.yaml';
        }
        this.manifestPath = manifestPath;
        this.manifest = null;          // parsed YAML root
        this.palettes = null;
        this.bitmaps = new Map();      // id → HTMLImageElement (or composed canvas)
        this.alphaMasks = new Map();   // interactive id → Uint8Array
        this.dimensions = new Map();   // id → { w, h }
        this.anchors = new Map();      // id → [cx, cy] in sprite-local px
        this.outlines = new Map();     // interactive id → HTMLCanvasElement (1-px gold edge)
        this._interactionArtIds = new Set();
        this.companions = new Map([
            ...MATERIAL_CHANNELS.filter((channel) => channel !== 'albedo'),
            ...AUXILIARY_SIDECAR_CHANNELS,
        ].map((channel) => [channel, new Map()]));
        this.atlasImages = new Map();  // `${atlasId}:${channel}` → HTMLImageElement
        this.atlasMetadata = new Map();// atlas id → deterministic metadata JSON
        this.actionStrips = new Map(); // agent id → { image, meta, path, channels }
        this._actionStripLoads = new Map();
        this._stripFailures = new Map();
        this._stripAlbedoBytes = 0;
        // Strips between admission and commit: id → { id, bytes, controller }.
        this._stripReservations = new Map();
        this._stripReservedBytes = 0;
        this._stripRefusals = new Map(); // agent id → { until, rank }
        this._stripSizes = new Map();
        this._decodeGate = createDecodeGate();
        this._warmStrip = null;
        this._useStripGroups = options.useStripGroups === true;
        this._stripGroups = new Map();
        this._stripGroupBytes = 0;
        this._stripGroupQueue = new Map();
        this._stripGroupLoads = new Map();
        this._actionStripLoadControllers = new Map();
        this._entriesCache = null;
        this._entryById = new Map();
        this.assetVersion = null;
        // IDs that resolved to the placeholder checker (404 or load error).
        // has(id) returns false for these so callers can skip drawing them.
        this.missing = new Set();
        // Per-asset miss records ({id, path}) collected across this load() pass;
        // flushed as one summary warn when load() resolves.
        this._loadMisses = [];
        // TerrainArtifactStore's settled-input gate reads assetVersion,
        // manifest, _entryById, _decodedLoaded, _materialAssetsEnabled,
        // _materialDecodedLoaded, _suspended, _disposed, _evictedOptionalEntries,
        // _optionalReloads and _optionalLoadMisses; its config hash also reads
        // atlasMetadata. Keep these decode/readiness semantics together.
        this._decodedLoaded = false;
        this._materialAssetsEnabled = options.materialAssets === true;
        this._materialDecodedLoaded = false;
        this._suspended = false;
        this._loadPromise = null;
        this._loadController = null;
        this._materialLoadPromise = null;
        this._materialLoadController = null;
        this._requestedCharacterIds = new Set();
        // Distinguishes "caller named a character set" from "caller named
        // nothing". Unspecified must keep loading every character sheet so
        // existing callers behave exactly as before.
        this._characterSelectionProvided = false;
        this._characterLoads = new Map();
        this._characterLoadControllers = new Map();
        this._characterFailures = new Map();
        this._loadGeneration = 0;
        this._decodePasses = 0;
        this._disposed = false;
        this._optionalLoadMisses = [];
        this._activeProfilePins = new Map();
        this._pinRevision = 0;
        this._pinRankCache = { revision: 0, ranks: new Map() };
        // False until a World draws its villagers: nobody has claimed art yet.
        this._pinsReady = false;
        this._sidecarSweep = null;
        this._evictedOptionalEntries = new Map();
        this._optionalReloads = new Map();
        this._optionalReloadController = null;
        this._resourceEstimateId = ++assetManagerResourceSequence;
        this._unregisterResourceEstimates = registerRendererResourceEstimateProvider(
            () => this._resourceEstimateLeaves(),
        );
        this._materialChannelCache = new Map();
        this._derivedArtQueue = createDerivedArtQueue();
        this._materialChannelRevision = 0;
        this._characterChannelRevisions = new Map();
    }

    load({ signal = null, characterIds = null, materialAssets = false } = {}) {
        if (this._disposed || this._suspended || signal?.aborted) return Promise.resolve(false);
        if (materialAssets) this._materialAssetsEnabled = true;
        this._rememberCharacterIds(characterIds);
        return this._ensureDecoded({ signal, loadManifest: !this.manifest }).then((loaded) => (
            loaded ? this._ensureRequestedCharacters({ signal }) : false
        ));
    }

    /**
     * Resume from the last committed exact-art sources. New identities and
     * unfinished material work never gate a World that already has core art.
     */
    resume({ signal = null, characterIds = null } = {}) {
        if (this._disposed) return Promise.resolve(false);
        if (signal?.aborted) return Promise.resolve(false);
        this._rememberCharacterIds(characterIds);
        this._suspended = false;
        if (this._materialDecodedLoaded) this._scheduleSidecarSweep();
        if (this._decodedLoaded) {
            const ready = Promise.resolve(true);
            ready.then(() => {
                if (this._disposed || this._suspended || signal?.aborted) return;
                const materials = this._materialAssetsEnabled && !this._materialDecodedLoaded
                    ? this._ensureMaterialDecoded({ signal }) : Promise.resolve(true);
                materials.then((loaded) => (
                    loaded ? this._ensureRequestedCharacters({ signal }) : false
                )).catch((error) => {
                    console.warn('[AssetManager] background asset load failed:', error);
                });
            });
            return ready;
        }
        return this._ensureDecoded({ signal, loadManifest: !this.manifest }).then((loaded) => (
            loaded ? this._ensureRequestedCharacters({ signal }) : false
        ));
    }

    /**
     * Pause work and release volatile art, retaining immutable committed sources
     * for a network-independent World return or graphics-context recovery.
     */
    suspend() {
        if (this._disposed) return;
        this._suspended = true;
        this._loadGeneration++;
        this._loadController?.abort?.();
        this._materialLoadController?.abort?.();
        this._abortDemandLoads();
        // Rendering pins are rebuilt by the resumed World. The exact source
        // set remains owned here until disposal, independently of those pins.
        this._clearProfilePins();
        this._invalidateDerivedArt();
        this._releaseInteractionArt();
    }

    _ensureDecoded({ signal = null, loadManifest = false } = {}) {
        if (this._disposed || this._suspended) return Promise.resolve(false);
        if (this._decodedLoaded) {
            if (this._materialAssetsEnabled && !this._materialDecodedLoaded) {
                return this._ensureMaterialDecoded({ signal });
            }
            return Promise.resolve(true);
        }
        if (this._loadPromise) {
            if (!this._loadController?.signal?.aborted) return this._loadPromise;
            const previous = this._loadPromise;
            return previous.catch(() => false).then(() => {
                if (this._disposed || this._suspended) return false;
                return this._ensureDecoded({ signal, loadManifest: loadManifest || !this.manifest });
            });
        }

        const controller = new AbortController();
        const generation = ++this._loadGeneration;
        const forwardAbort = () => controller.abort(signal?.reason);
        if (signal?.aborted) forwardAbort();
        else signal?.addEventListener?.('abort', forwardAbort, { once: true });
        this._loadController = controller;

        const operation = this._decodeAssets({
            signal: controller.signal,
            generation,
            loadManifest: loadManifest || !this.manifest,
        }).catch((err) => {
            if (
                controller.signal.aborted
                || this._disposed
                || this._suspended
                || err?.name === 'AbortError'
            ) return false;
            // The atlas and base loads share this generation. Stop outstanding
            // siblings before handing the failure to a potential retry.
            controller.abort();
            throw err;
        });
        const wrapped = operation.finally(() => {
            signal?.removeEventListener?.('abort', forwardAbort);
            if (this._loadPromise === wrapped) {
                this._loadPromise = null;
                this._loadController = null;
            }
        });
        this._loadPromise = wrapped;
        return wrapped;
    }

    // Metadata can settle before the initial roster. Only image selection
    // needs the snapshot, and a later load() reuses the parsed manifest.
    async prepareMetadata({ signal = null, parser = globalThis.jsyaml } = {}) {
        const generation = this._loadGeneration;
        if (!this._canCommitLoad(signal, generation)) return false;
        if (this.manifest) return true;
        const [yaml, manifestText, palettesText] = await Promise.all([
            parser,
            this._fetchText(this.manifestPath, { signal }),
            this._fetchText('assets/sprites/palettes.yaml', { signal }),
        ]);
        if (!this._canCommitLoad(signal, generation)) return false;
        let manifest, palettes;
        try {
            manifest = yaml.load(manifestText);
            palettes = yaml.load(palettesText);
        } catch (err) {
            throw new Error(`[AssetManager] failed to parse YAML: ${err.message}`);
        }
        const entries = this._flattenManifest(manifest);
        this._entryById = this._indexManifestEntries(entries);
        this._entriesCache = entries;
        this.manifest = manifest;
        this.palettes = palettes;
        this.assetVersion = manifest?.style?.assetVersion || null;
        return true;
    }

    async _decodeAssets({ signal, generation, loadManifest }) {
        if (loadManifest && !(await this.prepareMetadata({ signal }))) return false;
        if (!this._canCommitLoad(signal, generation)) return false;

        const entries = this._entriesCache || [];
        this._loadMisses = [];
        const criticalEntries = entries.filter((entry) => (
            entry?.sourceOnly !== true
            && entry?.seasonalOverlay !== true
            && (
                !this._isCharacterEntry(entry)
                || !this._characterSelectionProvided
                || this._requestedCharacterIds.has(entry.id)
            )
        ));
        const albedoReady = Promise.all(criticalEntries.map(entry => this._loadEntry(entry, { signal, generation })));
        // A concurrent loadMaterialAssets() can opt in during albedo decode.
        if (!this._materialAssetsEnabled) {
            await albedoReady;
            if (!this._canCommitLoad(signal, generation)) return false;
        }
        if (this._materialAssetsEnabled) {
            await this._decodeMaterialAssets({ signal, generation, albedoReady });
        }
        if (!this._canCommitLoad(signal, generation)) return false;

        this._decodedLoaded = true;
        this._decodePasses++;
        if (this._loadMisses.length > 0) {
            console.warn(
                `[AssetManager] missing ${this._loadMisses.length} assets:`,
                this._loadMisses.map(m => m.id)
            );
        }
        return true;
    }

    async loadMaterialAssets({ signal = null, characterIds = null } = {}) {
        if (this._disposed || this._suspended) return false;
        this._rememberCharacterIds(characterIds);
        this._materialAssetsEnabled = true;
        const decoded = await this._ensureDecoded({ signal, loadManifest: !this.manifest });
        if (!decoded) return false;
        const requested = [...this._requestedCharacterIds]
            .filter((id) => !this.bitmaps.has(id));
        if (requested.length > 0) {
            await Promise.all(requested.map((id) => this.requestCharacterAssets(id, { signal })));
            if (signal?.aborted || this._disposed || this._suspended) return false;
        }
        if (this._materialDecodedLoaded) return true;
        return this._ensureMaterialDecoded({ signal });
    }

    _ensureMaterialDecoded({ signal = null } = {}) {
        if (this._disposed || this._suspended || !this._materialAssetsEnabled) return Promise.resolve(false);
        if (this._materialDecodedLoaded) return Promise.resolve(true);
        if (this._materialLoadPromise) {
            if (!this._materialLoadController?.signal?.aborted) return this._materialLoadPromise;
            return this._materialLoadPromise.catch(() => false).then(() => (
                this._ensureMaterialDecoded({ signal })
            ));
        }

        const controller = new AbortController();
        const generation = this._loadGeneration;
        const forwardAbort = () => controller.abort(signal?.reason);
        if (signal?.aborted) forwardAbort();
        else signal?.addEventListener?.('abort', forwardAbort, { once: true });
        this._materialLoadController = controller;
        const operation = this._decodeMaterialAssets({
            signal: controller.signal,
            generation,
        }).then(() => this._canCommitLoad(controller.signal, generation));
        const wrapped = operation.finally(() => {
            signal?.removeEventListener?.('abort', forwardAbort);
            if (this._materialLoadPromise === wrapped) {
                this._materialLoadPromise = null;
                this._materialLoadController = null;
            }
        });
        this._materialLoadPromise = wrapped;
        return wrapped;
    }

    _canCommitLoad(signal, generation) {
        return !signal?.aborted
            && !this._disposed
            && !this._suspended
            && generation === this._loadGeneration;
    }

    _rememberCharacterIds(characterIds) {
        if (characterIds === null || characterIds === undefined) return;
        const ids = typeof characterIds === 'string' ? [characterIds] : characterIds;
        if (typeof ids[Symbol.iterator] !== 'function') return;
        // An explicit (even empty) selection opts into narrowed eager loading;
        // anything absent from it arrives later via requestCharacterAssets().
        this._characterSelectionProvided = true;
        for (const id of ids) {
            if (typeof id === 'string' && id.startsWith('agent.')) {
                this._requestedCharacterIds.add(id);
            }
        }
    }

    async _ensureRequestedCharacters({ signal = null } = {}) {
        const missingIds = [...this._requestedCharacterIds]
            .filter((id) => !this.has(id, { request: false }));
        if (missingIds.length === 0) return true;
        await Promise.all(missingIds.map((id) => (
            this.requestCharacterAssets(id, { signal })
        )));
        return !signal?.aborted && !this._disposed && !this._suspended;
    }

    _isCharacterEntry(entry) {
        return Boolean(entry?.id?.startsWith('agent.'));
    }

    /**
     * Ensure one manifest character sheet is resident. Calls for the same id
     * share one operation; a failed request remains drawable-safe and retries
     * with bounded backoff when a later frame asks for the character again.
     */
    requestCharacterAssets(id, { signal = null, retry = false } = {}) {
        if (typeof id !== 'string' || !id.startsWith('agent.')) return Promise.resolve(false);
        if (this._disposed || this._suspended || signal?.aborted) return Promise.resolve(false);
        this._requestedCharacterIds.add(id);
        if (this.has(id, { request: false })) return Promise.resolve(true);

        const existing = this._characterLoads.get(id);
        const demand = this._characterLoadControllers.get(id);
        if (existing && !demand.controller.signal.aborted) {
            return this._joinDemandLoad(existing, demand, signal);
        }

        const failure = this._characterFailures.get(id);
        if (!retry && failure && Date.now() < failure.retryAt) return Promise.resolve(false);

        if (!this.manifest) {
            return this._ensureDecoded({ signal, loadManifest: true }).then((loaded) => (
                Boolean(loaded && this.has(id, { request: false }))
            ));
        }
        const entry = this._entryById.get(id);
        if (!this._isCharacterEntry(entry)) return Promise.resolve(false);

        const controller = new AbortController();
        const generation = this._loadGeneration;
        const request = { controller, callers: 0 };
        this._characterLoadControllers.set(id, request);

        const operation = this._loadCharacterEntry(entry, {
            signal: controller.signal,
            generation,
        }).catch((error) => {
            if (
                controller.signal.aborted
                || this._disposed
                || this._suspended
                || error?.name === 'AbortError'
            ) return false;
            this._recordCharacterFailure(id, this._pathFor(entry), error?.message || 'load failed');
            return false;
        });
        const tracked = operation.finally(() => {
            if (this._characterLoads.get(id) === tracked) this._characterLoads.delete(id);
            if (this._characterLoadControllers.get(id) === request) {
                this._characterLoadControllers.delete(id);
            }
        });
        this._characterLoads.set(id, tracked);
        return this._joinDemandLoad(tracked, request, signal);
    }

    _joinDemandLoad(operation, request, signal) {
        request.callers++;
        if (!signal) return operation;
        return new Promise((resolve, reject) => {
            const cancel = () => {
                if (request.callers > 0 && --request.callers === 0) request.controller.abort(signal.reason);
                resolve(false);
            };
            signal.addEventListener('abort', cancel, { once: true });
            operation.then(resolve, reject).finally(() => signal.removeEventListener('abort', cancel));
            if (signal.aborted) cancel();
        });
    }

    async _loadCharacterEntry(entry, { signal, generation }) {
        const path = this._pathFor(entry);
        // Overlap optional action-strip fetch/decode with the base sheet so
        // first-action parity stays intact without a serial round trip.
        const stripPromise = this._launchOptionalStrip(entry, { signal, generation });
        let img;
        let ok;
        let reason;
        try {
            ({ img, ok, reason } = await this._loadOptionalImage(path, {
                signal, priority: this._decodePriority(DECODE_PRIORITY.BASE, entry.id),
            }));
        } catch (error) {
            this._discardActionStripPromise(stripPromise);
            throw error;
        }
        if (!this._canCommitLoad(signal, generation)) {
            this._releaseImage(img);
            this._discardActionStripPromise(stripPromise);
            return false;
        }
        if (!ok || !img) {
            this._recordCharacterFailure(entry.id, path, reason || 'load failed');
            this._discardActionStripPromise(stripPromise);
            return false;
        }
        this.missing.delete(entry.id);
        this._characterFailures.delete(entry.id);
        if (this._materialDecodedLoaded) {
            // Keep the albedo private until its declared material channels have
            // settled. This prevents a draw from caching a fallback material in
            // the narrow window between sheet and sidecar completion.
            try {
                await this._loadCharacterCompanions(entry, {
                    signal, generation, dimensions: { w: img.width, h: img.height },
                });
            } catch (error) {
                this._releaseImage(img);
                this._discardActionStripPromise(stripPromise);
                throw error;
            }
            if (!this._canCommitLoad(signal, generation)) {
                this._releaseImage(img);
                this._discardActionStripPromise(stripPromise);
                return false;
            }
        }
        this._storeBitmap(entry.id, img, {
            anchor: entry.anchor || null,
            generation,
        });
        if (stripPromise) {
            const fetched = await stripPromise;
            this._commitActionStrip(fetched, { signal, generation });
        }
        return true;
    }

    // Launch optional strip fetch and observe any rejection from launch so a
    // failure before await or on a failed/aborted base never surfaces as an
    // unhandled rejection, while awaiting the returned promise directly on a
    // successful base path still retains errors.
    _launchOptionalStrip(entry, { signal, generation }) {
        if (!entry?.actionStrip || !this._canFetchStrip(entry.id)) return null;
        const promise = this._fetchActionStrip(entry, { signal, generation });
        promise.catch(() => {});
        return promise;
    }

    _discardActionStripPromise(stripPromise) {
        if (!stripPromise) return;
        stripPromise.then(
            (fetched) => this._discardFetchedActionStrip(fetched),
            () => {},
        );
    }

    // Fetch and validate one optional action strip without mutating resident
    // state so callers can overlap it with the base sheet and discard cleanly
    // if the base sheet fails or the generation is superseded.
    //
    // The decoded bytes are reserved before the fetch and stay
    // reserved until the strip is committed or discarded.
    async _fetchActionStrip(entry, { signal, generation }) {
        const path = actionStripPathFor(entry?.actionStrip);
        if (!path) return null;
        // Admission may release canvases that the current draw already queued.
        await null;
        if (!this._canCommitLoad(signal, generation) || !this._canFetchStrip(entry.id)) return null;
        const reservation = this._reserveStrip(entry.id, this._stripSize(entry));
        if (!reservation) return null;
        const { controller } = reservation;
        const forwardAbort = () => controller.abort(signal?.reason);
        signal?.addEventListener?.('abort', forwardAbort, { once: true });
        let fetched = null;
        try {
            fetched = await this._decodeActionStrip(entry, path, reservation, generation);
            return fetched;
        } finally {
            signal?.removeEventListener?.('abort', forwardAbort);
            if (!fetched?.strip) this._releaseStripReservation(reservation);
        }
    }

    async _decodeActionStrip(entry, path, reservation, generation) {
        const meta = entry.actionStrip;
        const { signal } = reservation.controller;
        const { img, ok, reason } = await this._loadOptionalImage(path, {
            signal, priority: this._decodePriority(DECODE_PRIORITY.STRIP, entry.id),
        });
        if (!this._canCommitLoad(signal, generation)) {
            if (img) this._releaseImage(img);
            return null;
        }
        const invalid = !ok || !img ? (reason || 'load failed') : actionStripMismatch(meta, img);
        if (invalid) {
            if (img) this._releaseImage(img);
            return {
                id: entry.id,
                strip: null,
                misses: [{ id: entry.id, channel: 'actionStrip', path, reason: invalid }],
            };
        }
        const bytes = img.width * img.height * 4;
        this._stripSizes.set(entry.id, bytes);
        this._stripReservedBytes += bytes - reservation.bytes;
        reservation.bytes = bytes;
        const strip = {
            image: img, meta, path,
            channels: { albedo: img, material: null, emissive: null, occluder: null },
            companionsPending: true,
        };
        const misses = [];
        if (this._materialDecodedLoaded && !this._useStripGroups) {
            try {
                await this._loadStripCompanions(entry, strip, { signal, generation, misses });
            } catch (error) {
                this._discardFetchedActionStrip({ strip });
                throw error;
            }
        }
        if (!this._canCommitLoad(signal, generation)) {
            this._discardFetchedActionStrip({ strip });
            return null;
        }
        return { id: entry.id, strip, misses, reservation };
    }

    _recordOptionalMiss(miss, misses = this._optionalLoadMisses) {
        const prior = misses.find(item => item.id === miss.id && item.channel === miss.channel);
        if (prior) Object.assign(prior, miss);
        else misses.push(miss);
    }

    async _loadStripCompanions(entry, strip, {
        signal, generation, misses = this._optionalLoadMisses, tolerateErrors = false,
    }) {
        const { image, path, channels } = strip;
        const priority = this._decodePriority(DECODE_PRIORITY.STRIP, entry.id);
        let retryAt = 0;
        const companions = await Promise.allSettled(MATERIAL_CHANNELS.map(async channel => {
            if (channel === 'albedo' || channels[channel]) return;
            const companionPath = companionPathFor(entry, channel, path);
            if (!companionPath) return;
            // Full strips and cropped groups share the retry budget, even
            // if the warm images or the entire strip leave the cache.
            const key = entry.id + ':' + channel;
            if (this._stripFailures.get(key)?.retryAt === Infinity) return;
            let result;
            if (tolerateErrors) {
                try {
                    result = await this._loadOptionalImage(companionPath, { signal, priority });
                } catch (error) {
                    result = { ok: false, reason: String(error) };
                }
            } else {
                result = await this._loadOptionalImage(companionPath, { signal, priority });
            }
            const { img, ok, reason } = result;
            if (!this._canCommitLoad(signal, generation)) {
                this._releaseImage(img);
                return;
            }
            if (!ok || !img || img.width !== image.width || img.height !== image.height) {
                const next = this._recordStripFailure(key);
                if (next !== Infinity) retryAt = Math.max(retryAt, next);
                this._recordOptionalMiss({
                    id: entry.id,
                    channel: `actionStrip:${channel}`,
                    path: companionPath,
                    reason: reason || (!img ? 'load failed'
                        : `dimension ${img.width}x${img.height} != ${image.width}x${image.height}`),
                }, misses);
                this._releaseImage(img);
                return;
            }
            this._stripFailures.delete(key);
            channels[channel] = img;
        }));
        const failed = companions.find(result => result.status === 'rejected');
        if (failed) throw failed.reason;
        if (this._canCommitLoad(signal, generation)) {
            strip.companionsPending = retryAt > 0;
            strip.retryAt = retryAt;
        }
    }

    _discardFetchedActionStrip(fetched) {
        if (!fetched?.strip) return;
        for (const image of Object.values(fetched.strip.channels || {})) {
            if (image) this._releaseImage(image);
        }
        this._releaseStripReservation(fetched.reservation);
    }

    _commitActionStrip(fetched, { signal, generation }) {
        if (!fetched) return;
        const { reservation } = fetched;
        if (!this._canCommitLoad(signal, generation) || reservation?.controller.signal.aborted) {
            this._discardFetchedActionStrip(fetched);
            return;
        }
        for (const miss of fetched.misses || []) this._recordOptionalMiss(miss);
        if (!fetched.strip) {
            this._recordStripFailure(fetched.id);
            return;
        }
        this._stripFailures.delete(fetched.id);
        if (this.actionStrips.has(fetched.id)) {
            this._discardFetchedActionStrip(fetched);
            return;
        }
        // The reservation already made room, unless the PNG outgrew it.
        const { width, height } = fetched.strip.image;
        const bytes = width * height * 4;
        this._releaseStripReservation(reservation, { committed: true });
        if (!this._admitStrip(fetched.id, bytes)) {
            this._discardFetchedActionStrip(fetched);
            return;
        }
        this.actionStrips.set(fetched.id, fetched.strip);
        this._stripAlbedoBytes += bytes;
    }

    // Retry transient fetch errors on demand. A missing optional file must
    // eventually settle into the procedural fallback for this generation.
    _recordStripFailure(id) {
        const attempts = (this._stripFailures.get(id)?.attempts || 0) + 1;
        const retryAt = attempts >= 3 ? Infinity : Date.now() + CHARACTER_RETRY_BASE_MS * attempts;
        this._stripFailures.set(id, { attempts, retryAt });
        return retryAt;
    }

    _stripCooling(id) {
        return Date.now() < (this._stripFailures.get(id)?.retryAt || 0);
    }

    _stripSize({ id, actionStrip }) {
        if (!this._stripSizes.has(id)) {
            const rows = Object.values(actionStrip.groups || {}).reduce(
                (count, group) => Math.max(count, (group.rows?.[1] ?? -1) + 1), 0);
            const bytes = rows * AGENT_CELL_DIRECTIONS.length * actionStrip.cell ** 2 * 4;
            this._stripSizes.set(id, bytes || 0);
        }
        return this._stripSizes.get(id);
    }

    _canFetchStrip(id) {
        return !this.actionStrips.has(id) && !this._stripReservations.has(id)
            && !this._stripCooling(id) && !this._stripRefused(id);
    }

    // A refusal stands until it expires, the model gains priority, or strip
    // bytes are freed (which clears every refusal).
    _stripRefused(id) {
        const refusal = this._stripRefusals.get(id);
        if (!refusal) return false;
        if (performance.now() < refusal.until && this._pinRank(id) <= refusal.rank) return true;
        this._stripRefusals.delete(id);
        return false;
    }

    // Highest claim per asset: 3 selected, 2 waiting or errored, 1 drawn.
    _pinRanks() {
        const cache = this._pinRankCache;
        if (cache.revision !== this._pinRevision) {
            cache.revision = this._pinRevision;
            cache.ranks.clear();
            for (const pin of this._activeProfilePins.values()) {
                const rank = pin.selected ? 3 : pin.primary ? 2 : 1;
                for (const assetId of pin.assetIds) {
                    if (rank > (cache.ranks.get(assetId) || 0)) cache.ranks.set(assetId, rank);
                }
            }
        }
        return cache.ranks;
    }

    _pinRank(id) {
        return this._pinRanks().get(id) || 0;
    }

    _decodePriority(priority, id) {
        return () => (this._pinRank(id) >= 2 ? priority - 1 : priority);
    }

    _reserveStrip(id, bytes) {
        if (!this._admitStrip(id, bytes)) return null;
        const reservation = { id, bytes, controller: new AbortController() };
        this._stripReservations.set(id, reservation);
        this._stripReservedBytes += bytes;
        return reservation;
    }

    _releaseStripReservation(reservation, { committed = false } = {}) {
        if (!reservation || this._stripReservations.get(reservation.id) !== reservation) return;
        this._stripReservations.delete(reservation.id);
        this._stripReservedBytes -= reservation.bytes;
        if (!committed) this._stripRefusals.clear();
    }

    _cancelStripReservation(reservation) {
        this._releaseStripReservation(reservation);
        reservation.controller.abort();
    }

    // Make room for a strip, or refuse it for a while.
    _admitStrip(id, bytes) {
        const victims = this._stripVictims(id, bytes);
        if (!victims) {
            this._stripRefusals.set(id, {
                until: performance.now() + STRIP_REFUSAL_COOLDOWN_MS, rank: this._pinRank(id),
            });
            this._scheduleSidecarSweep(SIDECAR_PRESSURE_SWEEP_MS);
            return false;
        }
        this._stripRefusals.delete(id);
        for (const victim of victims) {
            const reservation = this._stripReservations.get(victim);
            if (reservation) this._cancelStripReservation(reservation);
            else this._releaseActionStrip(victim);
        }
        if (victims.length) this._scheduleSidecarSweep(SIDECAR_PRESSURE_SWEEP_MS);
        return true;
    }

    // Within a priority class prefer the least recently drawn strip, but keep a
    // hot working set stable. A promotion always wins over a lower-ranked
    // strip. One still loading, the last to queue first, is cancelled before a
    // resident one is lost.
    _stripVictims(incoming, bytes) {
        let excess = this._stripAlbedoBytes + this._stripReservedBytes + bytes - STRIP_ALBEDO_BUDGET;
        if (excess <= 0) return [];
        const rank = this._pinRank(incoming);
        const victims = [];
        const now = performance.now();
        for (let level = 0; level <= rank; level++) {
            if (level < rank) {
                for (const reservation of [...this._stripReservations.values()].reverse()) {
                    if (this._pinRank(reservation.id) !== level) continue;
                    victims.push(reservation.id);
                    excess -= reservation.bytes;
                    if (excess <= 0) return victims;
                }
            }
            for (const [id, strip] of this.actionStrips) {
                if (this._pinRank(id) !== level) continue;
                if (level === rank && now - strip.lastUse < 1000) return null;
                victims.push(id);
                excess -= strip.image.width * strip.image.height * 4;
                if (excess <= 0) return victims;
            }
        }
        return null;
    }

    // Lazily resident per demanded character. A missing, malformed, or
    // mis-sized strip leaves the character strip-less and rendering identical.
    async _loadActionStrip(entry, { signal, generation }) {
        const fetched = await this._fetchActionStrip(entry, { signal, generation });
        this._commitActionStrip(fetched, { signal, generation });
    }

    _releaseActionStrip(id) {
        const strip = this.actionStrips.get(id);
        if (!strip) return;
        this._stripAlbedoBytes = Math.max(0, this._stripAlbedoBytes - strip.image.width * strip.image.height * 4);
        this._actionStripLoadControllers.get(id)?.abort();
        this._stripGroupLoads.get(id)?.abort();
        if (this._warmStrip?.id === id) this._releaseWarmStrip();
        for (const [key, job] of this._stripGroupQueue) if (job.id === id) this._stripGroupQueue.delete(key);
        for (const [key, group] of this._stripGroups) {
            if (!key.startsWith(id + ':')) continue;
            this._stripGroupBytes -= group.bytes;
            this._stripGroups.delete(key);
            this._releaseGroup(group);
        }
        // Off-screen sprites may never redraw before the cache turns over.
        if (strip.onEvict) {
            for (const invalidate of strip.onEvict) invalidate();
            strip.onEvict.clear();
        }
        for (const image of Object.values(strip.channels)) if (image) this._releaseImage(image);
        this.actionStrips.delete(id);
        this._stripRefusals.clear();
    }

    async _loadCharacterCompanions(entry, { signal, generation, dimensions }) {
        const loads = [];
        for (const channel of MATERIAL_CHANNELS) {
            if (channel === 'albedo') continue;
            const path = companionPathFor(entry, channel, this._pathFor(entry));
            if (path) loads.push(this._loadCompanion(entry, channel, path, { signal, generation, dimensions }));
        }
        await Promise.all(loads);
    }

    _recordCharacterFailure(id, path, reason) {
        const previous = this._characterFailures.get(id);
        const attempts = (previous?.attempts || 0) + 1;
        const retryMs = Math.min(
            CHARACTER_RETRY_MAX_MS,
            CHARACTER_RETRY_BASE_MS * (2 ** Math.min(attempts - 1, 4)),
        );
        this._characterFailures.set(id, { attempts, retryAt: Date.now() + retryMs });
        this.missing.add(id);
        console.warn(`[AssetManager] character ${id} unavailable; retrying on demand: ${reason}`, path);
    }

    _abortDemandLoads() {
        this._releaseWarmStrip();
        this._stripGroupQueue.clear();
        for (const controller of this._stripGroupLoads.values()) controller.abort();
        this._stripGroupLoads.clear();
        this._optionalReloadController?.abort();
        this._optionalReloadController = null;
        this._optionalReloads.clear();
        for (const { controller } of this._characterLoadControllers.values()) controller.abort();
        this._characterLoadControllers.clear();
        this._characterLoads.clear();
        for (const controller of this._actionStripLoadControllers.values()) controller.abort();
        this._actionStripLoadControllers.clear();
        this._actionStripLoads.clear();
        for (const reservation of this._stripReservations.values()) this._cancelStripReservation(reservation);
        this._stripRefusals.clear();
        this._cancelSidecarSweep();
        for (const { controller } of this._seasonalLoads?.values() || []) controller.abort();
        this._seasonalLoads?.clear();
    }

    async _fetchText(path, { signal = null } = {}) {
        const r = await fetch(path, { signal });
        if (!r.ok) throw new Error(`[AssetManager] HTTP ${r.status} for ${path}`);
        return r.text();
    }

    _flattenManifest(root) {
        const out = [];
        const collect = (arr) => arr && arr.forEach(e => out.push(e));
        collect(root.characters);
        collect(root.equipment);
        collect(root.accessories);
        collect(root.statusOverlays);
        collect(root.buildings);
        collect(root.props);
        collect(root.vegetation);
        collect(root.terrain);
        collect(root.bridges);
        collect(root.atmosphere);
        collect(root.luts);
        return out;
    }

    /**
     * Load authored seasonal architectural overlays (`winter` or `autumn`)
     * off the critical boot path when a season activates. Idempotent per season.
     */
    requestSeasonalAssets(season, { signal: caller = null } = {}) {
        if (season !== 'winter' && season !== 'autumn') return Promise.resolve(false);
        if (this._disposed || this._suspended || caller?.aborted) return Promise.resolve(false);
        if (!this._entriesCache) return Promise.resolve(false);
        this._seasonalLoads ||= new Map();
        const existing = this._seasonalLoads.get(season);
        if (existing && !existing.controller.signal.aborted) {
            return existing.loaded ? existing.promise : this._joinDemandLoad(existing.promise, existing, caller);
        }
        const controller = new AbortController();
        const { signal } = controller;
        const request = { controller, callers: 0, loaded: false };
        const generation = this._loadGeneration;
        const entries = this._entriesCache;
        const jobs = [];
        for (const entry of entries) {
            if (!entry || entry.sourceOnly === true) continue;
            if (entry.seasonalOverlay === true && entry.id?.endsWith(`.${season}`)) {
                if (!this.has(entry.id, { request: false })) {
                    jobs.push(this._loadEntry(entry, { signal, generation }).then(() => !this.missing.has(entry.id)));
                }
            }
            if (entry.id?.startsWith('building.') && entry.layers) {
                const layer = entry.layers[season];
                if (layer && layer.seasonal === season) {
                    const layerId = `${entry.id}.${season}`;
                    if (!this.has(layerId, { request: false })) {
                        const layerPath = `assets/sprites/buildings/${entry.id}/${season}.png`;
                        jobs.push(this._loadLayer(layerId, layer, layerPath, { signal, generation }).then(() => !this.missing.has(layerId)));
                    }
                }
            }
        }
        request.promise = Promise.allSettled(jobs).then(results => {
            request.callers = 0;
            request.loaded = this._canCommitLoad(signal, generation)
                && results.every(result => result.status === 'fulfilled' && result.value);
            if (!request.loaded && this._seasonalLoads.get(season) === request) this._seasonalLoads.delete(season);
            return request.loaded;
        });
        this._seasonalLoads.set(season, request);
        return this._joinDemandLoad(request.promise, request, caller);
    }

    _indexManifestEntries(entries) {
        const indexed = new Map(entries.map((entry) => [entry.id, entry]));
        for (const entry of entries) {
            if (!entry.id?.startsWith('building.') || !entry.layers) continue;
            const parentAtlas = normalizeAtlasFrame(entry.atlasFrame);
            for (const [name, layer] of Object.entries(entry.layers)) {
                if (name === 'base') continue;
                const id = `${entry.id}.${name}`;
                indexed.set(id, {
                    ...layer,
                    id,
                    assetPath: `assets/sprites/buildings/${entry.id}/${name}.png`,
                    materialClass: layer.materialClass || entry.materialClass,
                    elevation: layer.elevation || entry.elevation,
                    occluder: layer.occluder || entry.occluder,
                    atlasFrame: parentAtlas?.atlas && layer?.atlasExclude !== true && !layer?.seasonal
                        ? { atlas: parentAtlas.atlas, key: id }
                        : null,
                    parentId: entry.id,
                });
            }
        }
        return indexed;
    }

    async _loadEntry(entry, { signal = null, generation = this._loadGeneration } = {}) {
        if (!this._canCommitLoad(signal, generation)) return;
        // Single-PNG entry (buildings are all single-image; composeGrid retired).
        const path = this._pathFor(entry);
        if (this.has(entry.id, { request: false })
            && (!entry.layers || Object.keys(entry.layers).every((name) => (
                name === 'base' || this.has(`${entry.id}.${name}`, { request: false })
            )))) {
            if (this._isCharacterEntry(entry)) await this._loadActionStrip(entry, { signal, generation });
            return;
        }
        const resident = this.get(entry.id, { request: false });
        // Overlap optional action-strip and overlay-layer fetches with the base
        // image so cold boot avoids serial round trips while keeping full
        // first-action and layer readiness before load() resolves.
        const stripPromise = this._isCharacterEntry(entry)
            ? this._launchOptionalStrip(entry, { signal, generation })
            : null;
        const layersPromise = entry.layers
            ? Promise.all(Object.entries(entry.layers).map(([name, layer]) => {
                if (name === 'base' || layer?.seasonal) return null;
                const layerId = `${entry.id}.${name}`;
                // Building overlay layers (e.g. watchfire, beacon) live beside the
                // base PNG at buildings/<id>/<name>.png — same convention the
                // composed-building loader uses. Without this, single-image
                // buildings with layers would misroute through _pathFor.
                const layerPath = entry.id.startsWith('building.')
                    ? `assets/sprites/buildings/${entry.id}/${name}.png`
                    : this._pathFor({ id: layerId, ...layer });
                return this._loadLayer(layerId, layer, layerPath, { signal, generation });
            }))
            : null;
        if (layersPromise) layersPromise.catch(() => {});
        let loadedImg;
        let ok;
        try {
            ({ img: loadedImg, ok } = resident && !this.missing.has(entry.id)
                ? { img: resident, ok: true }
                : await this._loadImage(path, {
                    signal, priority: this._decodePriority(DECODE_PRIORITY.BASE, entry.id),
                }));
        } catch (error) {
            this._discardActionStripPromise(stripPromise);
            throw error;
        }
        if (!this._canCommitLoad(signal, generation)) {
            if (loadedImg !== resident) this._releaseImage(loadedImg);
            this._discardActionStripPromise(stripPromise);
            if (layersPromise) await layersPromise.catch(() => {});
            return;
        }
        if (!ok) {
            this.missing.add(entry.id);
            this._loadMisses.push({ id: entry.id, path });
            if (this._isCharacterEntry(entry)) {
                const attempts = (this._characterFailures.get(entry.id)?.attempts || 0) + 1;
                this._characterFailures.set(entry.id, {
                    attempts,
                    retryAt: Date.now() + CHARACTER_RETRY_BASE_MS,
                });
            }
        } else {
            this.missing.delete(entry.id);
        }
        const normalizedImg = resident === loadedImg
            ? loadedImg : this._normalizeImageToManifestSize(entry, loadedImg);
        const img = resident === loadedImg ? loadedImg : this._applyStructureMask(entry, normalizedImg);
        const anchor = entry.anchor
            ? entry.anchor
            : entry.id.startsWith('building.')
                ? [Math.floor(img.width / 2), Math.floor(img.height * 7 / 8)]
                : null;
        this._storeBitmap(entry.id, img, {
            anchor,
            generation,
            // Only building bases participate in per-pixel hit testing and
            // hover outlines. Avoid deriving full-sheet buffers for every
            // character, terrain, prop, and atmosphere asset.
            buildMask: entry.id.startsWith('building.'),
        });
        // C2: characters loaded through the eager pass get their optional strip
        // as well, so residency does not depend on which path demanded them.
        if (stripPromise) {
            if (ok) {
                const fetched = await stripPromise;
                this._commitActionStrip(fetched, { signal, generation });
            } else {
                this._discardActionStripPromise(stripPromise);
            }
        }
        if (layersPromise) await layersPromise;
    }

    _storeBitmap(id, img, {
        anchor = null,
        mask = null,
        buildMask = false,
        generation = this._loadGeneration,
    } = {}) {
        if (this._disposed || this._suspended || generation !== this._loadGeneration) return;
        this.bitmaps.set(id, img);
        this.dimensions.set(id, { w: img.width, h: img.height });
        if (anchor) this.anchors.set(id, anchor);
        if (buildMask) this._interactionArtIds.add(id);
        if (!buildMask) return;
        const alphaMask = mask || this._buildAlphaMask(img);
        this.alphaMasks.set(id, alphaMask);
        // Hover outlines stay lazy and are baked on first getOutline(id) via
        // _ensureInteractionArt(), saving boot CPU and derived canvas memory.
    }

    async _loadLayer(
        layerId,
        layer,
        layerPath,
        { signal = null, generation = this._loadGeneration } = {},
    ) {
        if (this.has(layerId, { request: false })) return;
        const { img: loadedImg, ok } = await this._loadImage(layerPath, { signal });
        if (!this._canCommitLoad(signal, generation)) {
            this._releaseImage(loadedImg);
            return;
        }
        if (!ok) {
            this.missing.add(layerId);
            this._loadMisses.push({ id: layerId, path: layerPath });
        } else {
            this.missing.delete(layerId);
        }
        const img = this._normalizeImageToManifestSize({ id: layerId, ...layer }, loadedImg);
        this._storeBitmap(layerId, img, {
            anchor: layer.anchor || null,
            buildMask: false,
            generation,
        });
    }

    async _decodeCompanions({ signal, generation, characters }) {
        if (!this._canCommitLoad(signal, generation)) return;
        const sidecarLoads = [];
        for (const entry of this._entryById.values()) {
            if (entry?.sourceOnly === true || (this._isCharacterEntry(entry) && !this.bitmaps.has(entry.id))) continue;
            if (this._isCharacterEntry(entry)) characters.add(entry.id);
            const basePath = this._pathFor(entry);
            for (const channel of MATERIAL_CHANNELS) {
                if (channel === 'albedo') continue;
                const path = companionPathFor(entry, channel, basePath);
                if (!path) continue;
                sidecarLoads.push(this._loadCompanion(entry, channel, path, { signal, generation }));
            }
            for (const channel of AUXILIARY_SIDECAR_CHANNELS) {
                const path = auxiliarySidecarPathFor(entry, channel, basePath);
                if (!path) continue;
                sidecarLoads.push(this._loadCompanion(entry, channel, path, { signal, generation }));
            }
        }
        await Promise.all(sidecarLoads);
    }

    async _decodeMaterialAssets({ signal, generation, albedoReady = null }) {
        this._optionalLoadMisses = [];
        // Atlas dimensions come from their own metadata. Loose companions
        // depend on the normalized base dimensions and resident character set.
        const atlasLoads = (this.manifest?.atlases || []).map((atlas) => (
            this._loadAtlas(atlas, { signal, generation })
        ));
        const characters = new Set();
        const companions = albedoReady
            ? albedoReady.then(() => this._decodeCompanions({ signal, generation, characters }))
            : this._decodeCompanions({ signal, generation, characters });
        await Promise.all([companions, ...atlasLoads]);
        if (!this._canCommitLoad(signal, generation)) return false;
        const harbor = this.bitmaps.get('building.harbor');
        const pierHeights = this.companions.get('occluder')?.get('building.harbor');
        if (harbor && pierHeights) {
            const { harborMirrorProfile } = await import('./CoastBake.js');
            if (!this._canCommitLoad(signal, generation)) return false;
            this.harborMirrorColumns = harborMirrorProfile(harbor, pierHeights);
        }
        const forgeSurface = this.companions.get('surface')?.get('building.forge');
        if (forgeSurface && typeof OffscreenCanvas !== 'undefined') {
            const { hearth, chimney } = getBuildingVisual('forge').effectAnchors;
            const ctx = new OffscreenCanvas(1, 1).getContext('2d', { willReadFrequently: true });
            this.forgeWindHeights = [hearth, chimney].map(([x, y]) => {
                ctx.clearRect(0, 0, 1, 1);
                ctx.drawImage(forgeSurface, x, y, 1, 1, 0, 0, 1, 1);
                const [lo, hi] = ctx.getImageData(0, 0, 1, 1).data;
                return (lo | hi << 8) / 16;
            });
        }
        // Demand loads can publish sheets while companions or atlases await
        // decode. Reconcile each newcomer once, including arrivals during this
        // pass, then switch to private per-sheet loading without another await.
        while (this._canCommitLoad(signal, generation)) {
            const late = [];
            for (const id of this.bitmaps.keys()) {
                if (!id.startsWith('agent.') || characters.has(id)) continue;
                const entry = this._entryById.get(id);
                if (!entry) continue;
                characters.add(id);
                late.push(this._loadCharacterCompanions(entry, { signal, generation }));
            }
            if (!late.length) break;
            await Promise.all(late);
        }
        if (!this._canCommitLoad(signal, generation)) return false;
        this._invalidateDerivedArt();
        this._materialDecodedLoaded = true;
        this._scheduleSidecarSweep();
        if (this._optionalLoadMisses.length > 0) {
            console.warn(
                `[AssetManager] skipped ${this._optionalLoadMisses.length} optional material assets:`,
                this._optionalLoadMisses.map((miss) => `${miss.id}:${miss.channel}`),
            );
        }
        return true;
    }

    async _loadCompanion(entry, channel, path, { signal, generation, dimensions } = {}) {
        if (this.companions.get(channel)?.has(entry.id)) return;
        const { img, ok, reason } = await this._loadOptionalImage(path, {
            signal, priority: this._decodePriority(DECODE_PRIORITY.SIDECAR, entry.id),
        });
        if (!this._canCommitLoad(signal, generation)) {
            this._releaseImage(img);
            return;
        }
        if (!ok || !img) {
            this._recordOptionalMiss({ id: entry.id, channel, path, reason });
            return;
        }
        const albedoDims = dimensions || this.dimensions.get(entry.id);
        if (albedoDims && (img.width !== albedoDims.w || img.height !== albedoDims.h)) {
            this._releaseImage(img);
            this._recordOptionalMiss({
                id: entry.id,
                channel,
                path,
                reason: `dimension ${img.width}x${img.height} != ${albedoDims.w}x${albedoDims.h}`,
            });
            return;
        }
        this.companions.get(channel)?.set(entry.id, img);
    }

    async _loadAtlas(atlas, { signal, generation }) {
        if (!atlas?.id || !atlas?.metadata || !atlas?.channels) return;
        let metadata = this.atlasMetadata.get(atlas.id) || null;
        try {
            if (!metadata) {
                const text = await this._fetchText(this._versionedPath(atlas.metadata), { signal });
                metadata = JSON.parse(text);
            }
        } catch (err) {
            if (signal?.aborted) return;
            this._recordOptionalMiss({
                id: atlas.id,
                channel: 'metadata',
                path: atlas.metadata,
                reason: err.message,
            });
            return;
        }
        if (!this._canCommitLoad(signal, generation)) return;
        this.atlasMetadata.set(atlas.id, metadata);
        await Promise.all(Object.keys(atlas.channels).map(channel => {
            if (!MATERIAL_CHANNELS.includes(channel) || this.atlasImages.has(`${atlas.id}:${channel}`)) return;
            return this._reloadAtlasChannel(atlas, channel, { signal, generation });
        }));
    }

    _pathFor(entry) {
        if (entry.assetPath) return entry.assetPath;
        // Deterministic path mapping by id prefix.
        if (entry.id.startsWith('agent.')) return `assets/sprites/characters/${entry.id}/sheet.png`;
        if (entry.id.startsWith('equipment.')) return `assets/sprites/equipment/${entry.id}.png`;
        if (entry.id.startsWith('overlay.accessory.')) return `assets/sprites/overlays/${entry.id}.png`;
        if (entry.id.startsWith('overlay.status.')) return `assets/sprites/overlays/${entry.id}.png`;
        // Every other overlay (e.g. `overlay.inspectionGlass.rim`) lives flat
        // in `overlays/` under its own id; an explicit `assetPath` (the
        // pennant strip) has already won above.
        if (entry.id.startsWith('overlay.')) return `assets/sprites/overlays/${entry.id}.png`;
        if (entry.id.startsWith('building.')) return `assets/sprites/buildings/${entry.id}/base.png`;
        if (entry.id.startsWith('prop.')) return `assets/sprites/props/${entry.id}.png`;
        if (entry.id.startsWith('veg.')) return `assets/sprites/vegetation/${entry.id}.png`;
        if (entry.id.startsWith('terrain.')) return `assets/sprites/terrain/${entry.id}/sheet.png`;
        if (entry.id.startsWith('bridge.') || entry.id.startsWith('dock.')) return `assets/sprites/bridges/${entry.id}.png`;
        if (entry.id.startsWith('atmosphere.')) return `assets/sprites/atmosphere/${entry.id}.png`;
        // Hand-authored data images (palette ramps); `lut.<name>` → `luts/<name>.png`.
        if (entry.id.startsWith('lut.')) return `assets/sprites/luts/${entry.id.slice('lut.'.length)}.png`;
        return PLACEHOLDER_PATH;
    }

    _loadOptionalImage(path, { signal = null, priority = DECODE_PRIORITY.SIDECAR } = {}) {
        return new Promise((resolve) => {
            const img = new Image();
            let settled = false;
            const cleanup = () => {
                signal?.removeEventListener?.('abort', abort);
                img.onload = null;
                img.onerror = null;
            };
            const finish = (value) => {
                if (settled) return;
                settled = true;
                cleanup();
                resolve(value);
            };
            const abort = () => {
                img.onload = null;
                img.onerror = null;
                img.src = '';
                finish({ img: null, ok: false, reason: 'aborted' });
            };
            if (signal?.aborted) {
                abort();
                return;
            }
            signal?.addEventListener?.('abort', abort, { once: true });
            img.onload = async () => {
                await this._decodeImage(img, { signal, priority });
                if (!signal?.aborted) finish({ img, ok: true, reason: null });
            };
            img.onerror = () => finish({ img: null, ok: false, reason: 'load failed' });
            img.src = this._versionedPath(path);
        });
    }

    // Resolves with { img, ok } where ok=false means the real PNG failed and
    // img is the placeholder checker instead.
    _loadImage(path, { signal = null, priority = DECODE_PRIORITY.BASE } = {}) {
        return new Promise((resolve, reject) => {
            const img = new Image();
            let placeholder = null;
            let settled = false;
            const cleanup = () => {
                signal?.removeEventListener?.('abort', abort);
                img.onload = null;
                img.onerror = null;
                if (placeholder) {
                    placeholder.onload = null;
                    placeholder.onerror = null;
                }
            };
            const finish = (value, error = null) => {
                if (settled) return;
                settled = true;
                cleanup();
                if (error) reject(error);
                else resolve(value);
            };
            const abort = () => {
                img.onload = null;
                img.onerror = null;
                if (placeholder) {
                    placeholder.onload = null;
                    placeholder.onerror = null;
                    placeholder.src = '';
                }
                img.src = '';
                finish(null, signal?.reason instanceof Error
                    ? signal.reason
                    : new DOMException('Asset load aborted', 'AbortError'));
            };
            if (signal?.aborted) {
                abort();
                return;
            }
            signal?.addEventListener?.('abort', abort, { once: true });
            img.onload = async () => {
                await this._decodeImage(img, { signal, priority });
                if (!signal?.aborted) finish({ img, ok: true });
            };
            img.onerror = () => {
                if (signal?.aborted) return;
                placeholder = new Image();
                placeholder.onload = () => finish({ img: placeholder, ok: false });
                placeholder.onerror = () => finish({ img, ok: false });
                placeholder.src = this._versionedPath(PLACEHOLDER_PATH);
            };
            img.src = this._versionedPath(path);
        });
    }

    async _decodeImage(img, { signal = null, priority = DECODE_PRIORITY.BASE } = {}) {
        if (typeof img?.decode !== 'function') return;
        const generation = this._loadGeneration;
        await this._decodeGate.enter(priority);
        try {
            // Work queued before an abort or suspension is never committed.
            if (!signal?.aborted && generation === this._loadGeneration) await img.decode();
        } catch {
            // onload already established a drawable image. Some browsers
            // reject decode() for otherwise usable images, so keep that path.
        } finally {
            this._decodeGate.leave();
        }
    }

    _versionedPath(path) {
        if (!this.assetVersion || path.startsWith('data:')) return path;
        const separator = path.includes('?') ? '&' : '?';
        return `${path}${separator}v=${encodeURIComponent(this.assetVersion)}`;
    }

    _normalizeImageToManifestSize(entry, img) {
        if (!entry?.size || !img?.width || !img?.height) return img;
        if (entry.id?.startsWith('agent.') || entry.id?.startsWith('terrain.') || entry.id?.startsWith('atmosphere.')) {
            return img;
        }
        const target = entry.displaySize || entry.size;
        if (img.width === target && img.height === target) return img;

        const canvas = document.createElement('canvas');
        canvas.width = target;
        canvas.height = target;
        const ctx = canvas.getContext('2d');
        ctx.imageSmoothingEnabled = false;
        ctx.drawImage(img, 0, 0, target, target);
        return canvas;
    }

    // Legacy building sources can retain a baked site slab while the runtime
    // contract exposes structure-only pixels. The manifest mask is applied once
    // at load, before hit masks and hover outlines are derived.
    _applyStructureMask(entry, img) {
        const shapes = entry?.structureMask?.shapes;
        if (!entry?.id?.startsWith('building.') || !Array.isArray(shapes) || shapes.length === 0) {
            return img;
        }
        const canvas = document.createElement('canvas');
        canvas.width = img.width;
        canvas.height = img.height;
        const ctx = canvas.getContext('2d');
        ctx.imageSmoothingEnabled = false;
        ctx.drawImage(img, 0, 0);
        const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
        const data = imageData.data;
        for (let y = 0; y < canvas.height; y++) {
            for (let x = 0; x < canvas.width; x++) {
                const index = (y * canvas.width + x) * 4;
                if (data[index + 3] === 0) continue;
                const inside = this._structureMaskContains(shapes, x + 0.5, y + 0.5);
                const removeSiteColor = inside && this._matchesSiteColorCutout(
                    entry.structureMask,
                    x,
                    y,
                    data[index],
                    data[index + 1],
                    data[index + 2],
                );
                if (inside && !removeSiteColor) continue;
                data[index] = 0;
                data[index + 1] = 0;
                data[index + 2] = 0;
                data[index + 3] = 0;
            }
        }
        ctx.putImageData(imageData, 0, 0);
        return canvas;
    }

    _matchesSiteColorCutout(mask, x, y, red, green, blue) {
        const cutout = mask?.siteColorCutout;
        if (!cutout || y < Number(cutout.fromY || 0)) return false;
        if (cutout.family === 'grass' || cutout.family === 'grass-and-retaining') {
            const isGrass = green >= 34
                && green > red * 1.16
                && green > blue * 1.12;
            if (isGrass) return true;
        }
        if (cutout.family === 'grass-and-retaining' && y >= Number(cutout.lipFromY || Infinity)) {
            const isRetaining = red < 136
                && green < 82
                && blue < 108
                && red > green * 1.22
                && blue > green * 1.12;
            if (isRetaining) return true;
        }
        if (y >= Number(cutout.eraseOutsideProtectFromY || Infinity)) {
            const protectedShapes = cutout.protectShapes;
            return !Array.isArray(protectedShapes)
                || !this._structureMaskContains(protectedShapes, x + 0.5, y + 0.5);
        }
        return false;
    }

    _structureMaskContains(shapes, x, y) {
        for (const shape of shapes) {
            const rect = shape?.rect;
            if (Array.isArray(rect) && rect.length === 4) {
                const [rx, ry, rw, rh] = rect.map(Number);
                if (x >= rx && y >= ry && x < rx + rw && y < ry + rh) return true;
            }
            const polygon = shape?.polygon;
            if (Array.isArray(polygon) && polygon.length >= 3 && this._pointInPolygon(polygon, x, y)) {
                return true;
            }
        }
        return false;
    }

    _pointInPolygon(points, x, y) {
        let inside = false;
        for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
            const xi = Number(points[i]?.[0]);
            const yi = Number(points[i]?.[1]);
            const xj = Number(points[j]?.[0]);
            const yj = Number(points[j]?.[1]);
            const crosses = ((yi > y) !== (yj > y))
                && x < ((xj - xi) * (y - yi)) / ((yj - yi) || 1) + xi;
            if (crosses) inside = !inside;
        }
        return inside;
    }

    _buildAlphaMask(img) {
        if (!img?.width || !img.height) return new Uint8Array(0);
        const canvas = document.createElement('canvas');
        canvas.width = img.width;
        canvas.height = img.height;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(img, 0, 0);
        const mask = this._buildAlphaMaskFromCanvas(canvas);
        canvas.width = 0;
        canvas.height = 0;
        return mask;
    }

    _buildAlphaMaskFromCanvas(canvas) {
        const ctx = canvas.getContext('2d');
        const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
        const mask = new Uint8Array(canvas.width * canvas.height);
        for (let i = 0; i < mask.length; i++) mask[i] = data[i * 4 + 3] > ALPHA_THRESHOLD ? 1 : 0;
        return mask;
    }

    // Bake a 1-px gold (#f2d36b) outline as a transparent canvas the same size
    // as the sprite. Edge = pixel where the mask is empty AND any 4-neighbour
    // is filled. Baked lazily on first hover so per-frame outline draw is a
    // single ctx.drawImage while boot avoids upfront outline canvases.
    _bakeOutline(w, h, mask) {
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d');
        if (typeof ctx.createImageData === 'function' && typeof ctx.putImageData === 'function') {
            const imageData = ctx.createImageData(w, h);
            const data = imageData.data;
            for (let y = 0; y < h; y++) {
                const row = y * w;
                const hasUp = y > 0;
                const hasDown = y < h - 1;
                for (let x = 0; x < w; x++) {
                    const idx = row + x;
                    if (mask[idx]) continue;
                    const n = (hasUp && mask[idx - w])
                           || (hasDown && mask[idx + w])
                           || (x > 0 && mask[idx - 1])
                           || (x < w - 1 && mask[idx + 1]);
                    if (n) {
                        const off = idx * 4;
                        data[off] = 0xf2;
                        data[off + 1] = 0xd3;
                        data[off + 2] = 0x6b;
                        data[off + 3] = 0xff;
                    }
                }
            }
            ctx.putImageData(imageData, 0, 0);
            return canvas;
        }
        ctx.fillStyle = OUTLINE_COLOR;
        for (let y = 0; y < h; y++) {
            const row = y * w;
            const hasUp = y > 0;
            const hasDown = y < h - 1;
            let runStart = -1;
            for (let x = 0; x < w; x++) {
                const idx = row + x;
                const edge = !mask[idx] && (
                    (hasUp && mask[idx - w])
                    || (hasDown && mask[idx + w])
                    || (x > 0 && mask[idx - 1])
                    || (x < w - 1 && mask[idx + 1])
                );
                if (edge) {
                    if (runStart < 0) runStart = x;
                } else if (runStart >= 0) {
                    ctx.fillRect(runStart, y, x - runStart, 1);
                    runStart = -1;
                }
            }
            if (runStart >= 0) ctx.fillRect(runStart, y, w - runStart, 1);
        }
        return canvas;
    }

    get(id, { request = true } = {}) {
        const character = typeof id === 'string' && id.startsWith('agent.');
        if (character && (!this.bitmaps.has(id) || this.missing.has(id))) {
            if (request) this.requestCharacterAssets(id).catch(() => {});
            return undefined;
        }
        return this.bitmaps.get(id);
    }
    // Returns true only when the real PNG loaded successfully (not a placeholder).
    has(id, { request = true } = {}) {
        const available = this.bitmaps.has(id) && !this.missing.has(id);
        if (!available && request && typeof id === 'string' && id.startsWith('agent.')) {
            this.requestCharacterAssets(id).catch(() => {});
        }
        return available;
    }
    getMask(id) {
        this._ensureInteractionArt(id);
        return this.alphaMasks.get(id);
    }
    getDims(id) {
        if (typeof id === 'string' && id.startsWith('agent.') && !this.has(id)) return undefined;
        return this.dimensions.get(id);
    }
    getAnchor(id) { return this.anchors.get(id) ?? [0, 0]; }
    getOutline(id) {
        this._ensureInteractionArt(id, { outline: true });
        return this.outlines.get(id);
    }
    _ensureInteractionArt(id, { outline = false } = {}) {
        if (this._disposed || this._suspended || !this._interactionArtIds.has(id)) return;
        const image = this.bitmaps.get(id);
        if (!image) return;
        let mask = this.alphaMasks.get(id);
        if (!mask) {
            mask = this._buildAlphaMask(image);
            this.alphaMasks.set(id, mask);
        }
        if (outline && !this.outlines.has(id)) {
            this.outlines.set(id, this._bakeOutline(image.width, image.height, mask));
        }
    }
    getEntry(id) {
        return this._entryById.get(id);
    }
    // C2: `{ image, meta, path, channels }` for a resident action strip, or null.
    // Null is the byte-identical fallback contract — callers keep the existing
    // procedural overlay. Demanding a strip demands its character.
    getActionStrip(id, { request = true, companions = true } = {}) {
        const strip = this.actionStrips.get(id) || null;
        if (strip && request) {
            this.actionStrips.delete(id);
            this.actionStrips.set(id, strip);
            strip.lastUse = performance.now();
        }
        // Cold strips arrive before material decode. Demand their large
        // companions only when a pose actually needs them.
        if (strip?.companionsPending && request && companions && this._materialDecodedLoaded) {
            this._ensureActionStrip(id);
        }
        if (!strip && request && typeof id === 'string' && id.startsWith('agent.')
            && this.getEntry(id)?.actionStrip) {
            // A character whose sheet is already resident never re-enters the
            // demand path, so ask for the strip on its own.
            if (this.has(id, { request: false })) this._ensureActionStrip(id);
            else this.requestCharacterAssets(id).catch(() => {});
        }
        return strip;
    }
    // The layered renderer asks for one pose at a time. A 37-agent village
    // would otherwise retain over 600 MiB of full action lighting maps, even
    // when a character only checks whether it can run. Keep just the rows
    // the renderer will sample. A late group changes the model sheet key.
    actionGroupChannels(id, strip, group) {
        const rows = strip.meta?.groups?.[group]?.rows;
        if (!strip.companionsPending || this._actionStripLoads.has(id) || !rows || !this._materialDecodedLoaded
            || this._suspended || this._disposed || typeof document === 'undefined') return null;
        const key = id + ':' + group;
        const cached = this._stripGroups.get(key);
        if (cached) {
            cached.lastUse = performance.now();
            this._stripGroups.delete(key);
            this._stripGroups.set(key, cached);
            return cached;
        }
        if (this.actionStrips.get(id) !== strip || Date.now() < strip.retryAt) return null;
        if (!this._stripGroupQueue.has(key)) {
            const cell = strip.image.width / AGENT_CELL_DIRECTIONS.length;
            const h = (rows[1] - rows[0] + 1) * cell;
            // If the entire working set is hot, use the palette fallback
            // until a group ages out. Do not chase a full LRU every frame.
            if (this._stripGroupBytes + strip.image.width * h * 12 > STRIP_GROUP_BUDGET) {
                const oldest = this._stripGroups.values().next().value;
                if (oldest && performance.now() - oldest.lastUse < 1000) return null;
            }
            this._stripGroupQueue.set(key, { id, strip, y: rows[0] * cell, h });
            this._pumpStripGroups();
        }
        return null;
    }

    _pumpStripGroups() {
        // One decode per model serves all its queued poses, including any
        // requested while the images were still in flight.
        for (const { id, strip } of this._stripGroupQueue.values()) {
            if (this._stripGroupLoads.size >= 3) break;
            if (this._stripGroupLoads.has(id)) continue;
            const controller = new AbortController();
            this._stripGroupLoads.set(id, controller);
            this._decodeStripGroups(id, strip, controller.signal).catch(error => {
                if (controller.signal.aborted) return;
                strip.retryAt = Date.now() + CHARACTER_RETRY_BASE_MS;
                this._recordOptionalMiss({ id, channel: 'actionStrip:group', reason: String(error) });
                for (const [key, job] of this._stripGroupQueue) {
                    if (job.strip === strip) this._stripGroupQueue.delete(key);
                }
            }).finally(() => {
                if (this._stripGroupLoads.get(id) !== controller) return;
                this._stripGroupLoads.delete(id);
                this._pumpStripGroups();
            });
        }
    }

    async _decodeStripGroups(id, strip, signal) {
        const temp = this._warmStrip?.id === id ? this._warmStrip : { id, ...strip, channels: {} };
        if (temp === this._warmStrip) this._warmStrip = null;
        try {
            if (temp.companionsPending) {
                await this._loadStripCompanions(this.getEntry(id), temp, {
                    signal, generation: this._loadGeneration, tolerateErrors: true,
                });
            }
            if (signal.aborted || this.actionStrips.get(id) !== strip) return;
            strip.retryAt = temp.retryAt;
            for (const [key, job] of this._stripGroupQueue) {
                if (job.strip !== strip) continue;
                this._stripGroupQueue.delete(key);
                if (!temp.companionsPending) this._cropStripGroup(key, job, temp.channels);
            }
            // Keep at most one full set for sequential pose changes. All
            // other models retain only the rows they actually sampled.
            if (this._useStripGroups) {
                this._releaseWarmStrip();
                this._warmStrip = temp;
            }
        } finally {
            if (this._warmStrip !== temp) this._releaseGroup(temp);
        }
    }

    _releaseWarmStrip() {
        if (this._warmStrip) this._releaseGroup(this._warmStrip);
        this._warmStrip = null;
    }

    _cropStripGroup(key, { y, h }, channels) {
        const result = { y, channels: {}, bytes: 0, lastUse: performance.now() };
        try {
            for (const [channel, image] of Object.entries(channels)) {
                const canvas = document.createElement('canvas');
                result.channels[channel] = canvas;
                canvas.width = image.width;
                canvas.height = h;
                const ctx = canvas.getContext('2d', { willReadFrequently: true });
                ctx.drawImage(image, 0, y, image.width, h, 0, 0, image.width, h);
                result.bytes += image.width * h * 4;
            }
        } catch (error) {
            this._releaseGroup(result);
            throw error;
        }
        while (this._stripGroupBytes + result.bytes > STRIP_GROUP_BUDGET && this._stripGroups.size) {
            const [oldKey, old] = this._stripGroups.entries().next().value;
            this._stripGroupBytes -= old.bytes;
            this._stripGroups.delete(oldKey);
            this._releaseGroup(old);
        }
        this._stripGroups.set(key, result);
        this._stripGroupBytes += result.bytes;
    }

    _releaseGroup(group) {
        for (const image of Object.values(group.channels)) this._releaseImage(image);
    }

    _ensureActionStrip(id) {
        const inFlight = this._actionStripLoads.get(id) || this._characterLoads.get(id);
        if (inFlight) return inFlight;
        const entry = this.getEntry(id);
        const strip = this.actionStrips.get(id);
        if (!entry?.actionStrip || this._disposed || this._suspended
            || (strip ? this._stripCooling(id) : !this._canFetchStrip(id))
            || this._stripGroupLoads.has(id) || Date.now() < strip?.retryAt) return Promise.resolve();
        if (strip && this._warmStrip?.id === id) {
            // A full-channel consumer can take ownership of the grouped
            // decoder's images without fetching the strip a second time.
            Object.assign(strip.channels, this._warmStrip.channels);
            strip.companionsPending = this._warmStrip.companionsPending;
            this._warmStrip = null;
            if (!strip.companionsPending) return Promise.resolve();
        }
        const controller = new AbortController();
        this._actionStripLoadControllers.set(id, controller);
        const options = { signal: controller.signal, generation: this._loadGeneration, tolerateErrors: true };
        const operation = (strip
            ? this._loadStripCompanions(entry, strip, options)
            : this._loadActionStrip(entry, options))
            .catch(() => {
                if (controller.signal.aborted) return;
                if (strip) strip.retryAt = Date.now() + CHARACTER_RETRY_BASE_MS;
                else this._recordStripFailure(id);
            })
            .finally(() => {
                if (this._actionStripLoads.get(id) === operation) this._actionStripLoads.delete(id);
                if (this._actionStripLoadControllers.get(id) === controller) {
                    this._actionStripLoadControllers.delete(id);
                }
            });
        this._actionStripLoads.set(id, operation);
        return operation;
    }
    getCompanion(id, channel) {
        const image = this.companions.get(channel)?.get(id) || null;
        if (!image) this._reloadOptionalEntry(`companion:${channel}:${id}`);
        return image;
    }
    // Compatibility name used by GPU scene builders; companion channels are
    // the same optional sidecar images and still never use checker fallback.
    getSidecar(id, channel) {
        return this.getCompanion(id, channel);
    }
    getMaterialSidecar(id, channel = 'material') {
        return this.getCompanion(id, channel);
    }
    getMaterialChannels(id) {
        // Loose albedo uses local UVs, including when an atlas page is available.
        const resolved = this.resolveMaterialChannels(id, null, { crop: true });
        return Object.fromEntries(MATERIAL_CHANNELS.map(channel => [channel, resolved[channel]]));
    }
    getMaterialMetadata(id) {
        const entry = this.getEntry(id) || { id };
        return normalizeMaterialMetadata(entry);
    }
    getAtlas(atlasId, channel = 'albedo') {
        const image = this.atlasImages.get(`${atlasId}:${channel}`) || null;
        if (!image) this._reloadOptionalEntry(`atlas:${atlasId}:${channel}`);
        return image;
    }
    getAtlasChannels(atlasId) {
        return Object.fromEntries(MATERIAL_CHANNELS.map((channel) => [
            channel,
            this.getAtlas(atlasId, channel),
        ]));
    }
    getAtlasMetadata(atlasId) {
        return this.atlasMetadata.get(atlasId) || null;
    }
    getAtlasFrame(id, frameKey = null) {
        const entry = this.getEntry(id);
        const declaration = normalizeAtlasFrame(entry?.atlasFrame);
        if (!declaration?.atlas) return null;
        const metadata = this.getAtlasMetadata(declaration.atlas);
        if (!metadata?.frames) return null;
        const key = frameKey
            ? `${declaration.keyPrefix || declaration.key || id}/${frameKey}`
            : declaration.key || id;
        const frame = metadata.frames[key];
        if (!frame) return null;
        return {
            atlas: declaration.atlas,
            key,
            ...frame,
        };
    }

    // C5: sidecar, then atlas, then the deterministic fallback. Cache lookup
    // only — cropping and packing run on the derived-art queue so a visible
    // draw never waits on pixel archaeology.
    resolveMaterialChannels(id, frameKey = null, hint = {}) {
        const declaration = normalizeAtlasFrame(this.getEntry(id)?.atlasFrame);
        const atlasKey = declaration?.atlas || '';
        const cropRequested = Boolean(hint.crop || frameKey);
        const resolvedFrameKey = frameKey
            || (cropRequested ? `${declaration?.key || id || ''}#local` : (declaration?.key || id || ''));
        // Frame names such as walk/s/0 are local to a character, not an atlas.
        // This same qualified identity also owns the queued crop job.
        const cacheKey = materialChannelCacheKey(
            this.assetVersion, atlasKey, `${id}::${resolvedFrameKey}`,
        );
        const cached = this._materialChannelCache.get(cacheKey);
        if (cached?.ready && cached.generation === this._loadGeneration) return cached;

        const sidecar = {
            material: this.getCompanion(id, 'material'),
            emissive: this.getCompanion(id, 'emissive'),
            occluder: this.getCompanion(id, 'occluder'),
        };
        const frame = this.getAtlasFrame(id, frameKey);
        const atlasId = frame?.atlas || atlasKey || null;
        // A loose channel and an atlas page cannot share UVs. A missing frame
        // leaves the loose channels usable, but cannot supply any atlas pixels.
        const atlas = frame?.rect ? {
            material: !sidecar.material && this.getAtlas(atlasId, 'material'),
            emissive: !sidecar.emissive && this.getAtlas(atlasId, 'emissive'),
            occluder: !sidecar.occluder && this.getAtlas(atlasId, 'occluder'),
        } : {};
        const picked = resolveMaterialChannelSources({ sidecar, atlas });
        const usesAtlas = Object.values(picked.channels).some(channel => channel.origin === 'atlas');
        const page = picked.origin === 'atlas' && !cropRequested && this.getAtlas(atlasId, 'albedo');
        const crop = usesAtlas && !page;
        const localOrigin = picked.origin === 'sidecar' ? 'sidecar' : 'fallback';
        const result = {
            id,
            frameKey: resolvedFrameKey,
            origin: page ? 'atlas' : localOrigin,
            layout: page ? 'atlas-rect' : localOrigin,
            albedo: page || this.get(id),
            material: page ? picked.material : sidecar.material,
            emissive: page ? picked.emissive : sidecar.emissive,
            occluder: page ? picked.occluder : sidecar.occluder,
            frame,
            atlas: atlasId,
            revision: `${cacheKey}::${this._materialChannelRevision}::${this._characterChannelRevisions.get(id) || 0}`,
            ready: !crop,
            generation: this._loadGeneration,
            pixels: picked.pixels,
        };
        // A lazy character can publish its base and companions after this lookup.
        if (crop || result.albedo) this._materialChannelCache.set(cacheKey, result);
        if (crop) this._enqueueAtlasFrameCrop({ cacheKey, result, picked, hint });
        return result;
    }

    enqueueDerivedArt(job) {
        this._derivedArtQueue.enqueue(job);
    }

    get derivedArtGeneration() {
        return this._materialChannelRevision;
    }

    _enqueueAtlasFrameCrop({ cacheKey, result, picked, hint = {} }) {
        const { generation, frame } = result;
        this._derivedArtQueue.enqueue({
            key: cacheKey,
            kind: hint.kind || 'agent',
            status: hint.status,
            selected: hint.selected,
            onScreen: hint.onScreen !== false,
            build: () => {
                if (!this._canCommitLoad(null, generation) || this._materialChannelCache.get(cacheKey) !== result) return;
                const crops = this._composeAtlasFrameCrop(frame, picked, result.albedo);
                if (!crops || !this._canCommitLoad(null, generation)) {
                    if (crops) this._releaseCroppedChannels(crops);
                    return;
                }
                this._materialChannelCache.set(cacheKey, {
                    ...result, ...crops, crops,
                    origin: picked.origin,
                    layout: 'frame-local',
                    ready: true,
                });
            },
        });
    }

    _composeAtlasFrameCrop(frame, picked, albedo) {
        if (!frame?.rect || typeof document === 'undefined') return null;
        const { w, h } = frame.rect;
        if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) return null;
        const crop = (source, rect) => {
            if (!source || !rect) return null;
            const { x, y } = rect;
            if (![x, y].every(Number.isFinite) || x < 0 || y < 0
                || x + w > source.width || y + h > source.height) return null;
            const canvas = document.createElement('canvas');
            canvas.width = w;
            canvas.height = h;
            const ctx = canvas.getContext('2d', { alpha: true });
            if (!ctx) return null;
            ctx.imageSmoothingEnabled = false;
            ctx.drawImage(source, x, y, w, h, 0, 0, w, h);
            return canvas;
        };
        // Only these canvases belong to the derived cache. A matching loose
        // bitmap is borrowed from the source cache and must survive suspension.
        const crops = {};
        if (picked.origin === 'atlas' || !albedo) {
            const page = this.getAtlas(frame.atlas, 'albedo');
            if (page) crops.albedo = crop(page, frame.rect);
        }
        if (!('albedo' in crops) && albedo && (albedo.width !== w || albedo.height !== h)) {
            crops.albedo = crop(albedo, frame.sourceRect);
        }
        for (const [name, { origin, source }] of Object.entries(picked.channels)) {
            if (origin === 'atlas') crops[name] = crop(source, frame.rect);
            else if (source && (source.width !== w || source.height !== h)) {
                crops[name] = crop(source, frame.sourceRect);
            }
        }
        return crops;
    }

    _releaseCroppedChannels(channels = {}) {
        for (const image of Object.values(channels)) this._releaseImage(image);
    }

    _invalidateOptionalChannels(keys) {
        const ids = new Set(), atlases = new Set();
        for (const key of keys) {
            const parts = key.split(':');
            if (parts[0] === 'companion') ids.add(parts.slice(2).join(':'));
            if (parts[0] === 'atlas') atlases.add(parts.slice(1, -1).join(':'));
        }
        for (const [key, entry] of this._materialChannelCache) {
            if (!ids.has(entry.id) && !atlases.has(entry.atlas)) continue;
            this._derivedArtQueue.cancel(key);
            if (entry.crops) this._releaseCroppedChannels(entry.crops);
            this._materialChannelCache.delete(key);
        }
        // The shared revision rebuilds every World prop descriptor. A character
        // sidecar coming or going only concerns that character.
        let worldChanged = atlases.size > 0;
        for (const id of ids) {
            if (id.startsWith('agent.')) {
                this._characterChannelRevisions.set(id, (this._characterChannelRevisions.get(id) || 0) + 1);
            } else worldChanged = true;
        }
        if (worldChanged) this._materialChannelRevision++;
    }

    _invalidateDerivedArt() {
        this._derivedArtQueue?.bumpGeneration();
        for (const entry of this._materialChannelCache.values()) {
            if (entry.crops) this._releaseCroppedChannels(entry.crops);
        }
        this._materialChannelCache.clear();
        this._materialChannelRevision += 1;
    }
    materialDebugSnapshot() {
        const assets = [];
        for (const entry of this._entryById.values()) {
            if (!entry?.materialClass && !entry?.atlasFrame) continue;
            const atlasFrame = normalizeAtlasFrame(entry.atlasFrame);
            const available = Object.fromEntries(MATERIAL_CHANNELS
                .filter((channel) => channel !== 'albedo')
                .map((channel) => [channel, Boolean(
                    this.companions.get(channel)?.has(entry.id)
                    || (atlasFrame?.atlas && this.atlasImages.has(`${atlasFrame.atlas}:${channel}`)),
                )]));
            assets.push(materialDebugDescriptor(entry, available));
        }
        return {
            enabled: this._materialAssetsEnabled,
            decodedLoaded: this._materialDecodedLoaded,
            atlases: [...this.atlasMetadata.keys()].sort(),
            optionalMisses: [...this._optionalLoadMisses],
            assets,
        };
    }

    cacheStats() {
        let bitmapPixels = 0;
        let decodedBitmapPixels = 0;
        let derivedBitmapPixels = 0;
        let maskBytes = 0;
        let outlinePixels = 0;
        let companionPixels = 0;
        let atlasPixels = 0;
        for (const bitmap of this.bitmaps.values()) {
            const pixels = Math.max(0, Number(bitmap?.width) || 0) * Math.max(0, Number(bitmap?.height) || 0);
            bitmapPixels += pixels;
            if (typeof bitmap?.getContext === 'function') derivedBitmapPixels += pixels;
            else decodedBitmapPixels += pixels;
        }
        for (const mask of this.alphaMasks.values()) maskBytes += mask?.byteLength || 0;
        for (const outline of this.outlines.values()) {
            outlinePixels += Math.max(0, Number(outline?.width) || 0) * Math.max(0, Number(outline?.height) || 0);
        }
        for (const channel of this.companions.values()) {
            for (const image of channel.values()) {
                companionPixels += Math.max(0, Number(image?.width) || 0) * Math.max(0, Number(image?.height) || 0);
            }
        }
        for (const image of this.atlasImages.values()) {
            atlasPixels += Math.max(0, Number(image?.width) || 0) * Math.max(0, Number(image?.height) || 0);
        }
        let cropPixels = 0;
        for (const entry of this._materialChannelCache.values()) {
            if (!entry.crops) continue;
            for (const image of Object.values(entry.crops)) {
                if (image) cropPixels += image.width * image.height;
            }
        }
        let actionStripPixels = 0;
        let actionStripCompanionPixels = 0;
        for (const image of Object.values(this._warmStrip?.channels || {})) {
            actionStripCompanionPixels += image.width * image.height;
        }
        for (const strip of this.actionStrips.values()) {
            for (const [channel, image] of Object.entries(strip.channels || {})) {
                const pixels = Math.max(0, Number(image?.width) || 0) * Math.max(0, Number(image?.height) || 0);
                if (channel === 'albedo') actionStripPixels += pixels;
                else actionStripCompanionPixels += pixels;
            }
        }
        // Browser image/canvas implementations do not expose allocation size.
        // RGBA width x height is therefore a diagnostic estimate, not a claim
        // that every backing allocation is simultaneously resident or exact.
        const baseDecodedImageEstimateBytes = (decodedBitmapPixels + actionStripPixels) * 4;
        const optionalMaterialImageEstimateBytes = (companionPixels + atlasPixels + actionStripCompanionPixels) * 4;
        const decodedImageEstimateBytes = baseDecodedImageEstimateBytes + optionalMaterialImageEstimateBytes;
        const derivedCanvasEstimateBytes = (derivedBitmapPixels + outlinePixels + cropPixels) * 4 + maskBytes + this._stripGroupBytes;
        const stats = {
            bitmaps: this.bitmaps.size,
            bitmapPixels,
            masks: this.alphaMasks.size,
            maskBytes,
            outlines: this.outlines.size,
            outlinePixels,
            companions: [...this.companions.values()].reduce((sum, channel) => sum + channel.size, 0),
            companionPixels,
            atlasImages: this.atlasImages.size,
            atlasPixels,
            atlasMetadata: this.atlasMetadata.size,
            // Retain the original enumerable diagnostic contract. The value is
            // still an RGBA dimension estimate despite this legacy field name.
            materialTextureBytes: optionalMaterialImageEstimateBytes,
            missing: this.missing.size,
            optionalMissing: this._optionalLoadMisses.length,
            decodedLoaded: this._decodedLoaded,
            materialAssetsEnabled: this._materialAssetsEnabled,
            materialDecodedLoaded: this._materialDecodedLoaded,
            suspended: this._suspended,
            loadInFlight: this._loadPromise !== null,
            decodePasses: this._decodePasses,
        };
        // New accounting diagnostics are non-enumerable so existing snapshot
        // consumers keep their stable shape. They remain normal readable API
        // properties and are consumed directly by the unified ledger.
        Object.defineProperties(stats, {
            ownership: { value: {
                decodedImages: {
                    ownershipClass: RESOURCE_OWNERSHIP.CPU_DECODED,
                    estimateBytes: baseDecodedImageEstimateBytes,
                },
                normalizedBitmapsAndOutlines: {
                    ownershipClass: RESOURCE_OWNERSHIP.CPU_DERIVED,
                    estimateBytes: (derivedBitmapPixels + outlinePixels) * 4,
                },
                materialCrops: {
                    ownershipClass: RESOURCE_OWNERSHIP.CPU_DERIVED,
                    estimateBytes: cropPixels * 4,
                },
                alphaMasks: {
                    ownershipClass: RESOURCE_OWNERSHIP.CPU_DERIVED,
                    estimateBytes: maskBytes,
                },
                optionalMaterialImages: {
                    ownershipClass: RESOURCE_OWNERSHIP.CPU_DECODED,
                    estimateBytes: optionalMaterialImageEstimateBytes,
                },
            } },
            decodedImageEstimateBytes: { value: decodedImageEstimateBytes },
            derivedCanvasEstimateBytes: { value: derivedCanvasEstimateBytes },
            materialTextureEstimateBytes: { value: optionalMaterialImageEstimateBytes },
            retainedSourceEstimateBytes: { value: (
                bitmapPixels + companionPixels + atlasPixels
                + actionStripPixels + actionStripCompanionPixels
            ) * 4 },
            optionalSidecarHighWaterEstimateBytes: { value: OPTIONAL_SIDECAR_HIGH_WATER_ESTIMATE_BYTES },
            companionEstimateBytes: { value: companionPixels * 4 },
            atlasEstimateBytes: { value: atlasPixels * 4 },
            materialCropEstimateBytes: { value: cropPixels * 4 },
            actionStripAlbedoEstimateBytes: { value: actionStripPixels * 4 },
            actionStripCompanionEstimateBytes: { value: actionStripCompanionPixels * 4 },
            actionStripEstimateBytes: { value: (actionStripPixels + actionStripCompanionPixels) * 4 },
            actionStripReservedBytes: { value: this._stripReservedBytes },
            actionStripGroupBytes: { value: this._stripGroupBytes },
            decodesInFlight: { value: this._decodeGate.active },
            decodesQueued: { value: this._decodeGate.queued },
            pending: { value: this._stripGroupQueue.size + this._actionStripLoads.size },
            actionStrips: { value: this.actionStrips.size },
            actionStripPixels: { value: actionStripPixels + actionStripCompanionPixels },
            activeProfileKeys: { value: [...this._activeProfilePins.keys()].sort() },
            selectedProfilePins: { value: [...this._activeProfilePins]
                .filter(([, pin]) => pin.selected)
                .map(([key]) => key)
                .sort() },
            primaryProfilePins: { value: [...this._activeProfilePins]
                .filter(([, pin]) => pin.primary)
                .map(([key]) => key)
                .sort() },
            evictedOptionalEntries: { value: this._evictedOptionalEntries.size },
        });
        return stats;
    }

    _resourceEstimateLeaves() {
        const stats = this.cacheStats();
        return {
            cpuDecoded: [{
                key: `asset-manager:${this._resourceEstimateId}:decoded`,
                estimateBytes: stats.decodedImageEstimateBytes,
            }],
            cpuDerived: [{
                key: `asset-manager:${this._resourceEstimateId}:derived`,
                estimateBytes: stats.derivedCanvasEstimateBytes,
            }],
        };
    }

    retainProfileAssets(profileKey, assetIds = [], { selected = false, primary = false } = {}) {
        if (!profileKey) return;
        const pin = {
            assetIds: new Set(assetIds.filter(Boolean)),
            selected: Boolean(selected),
            primary: Boolean(primary),
        };
        this._pinsReady = true;
        const previous = this._activeProfilePins.get(profileKey);
        if (previous && previous.selected === pin.selected && previous.primary === pin.primary
            && previous.assetIds.size === pin.assetIds.size
            && [...pin.assetIds].every(id => previous.assetIds.has(id))) return;
        this._activeProfilePins.set(profileKey, pin);
        this._pinRevision++;
    }

    releaseProfileAssets(profileKey) {
        if (!profileKey || !this._activeProfilePins.delete(profileKey)) return;
        this._pinRevision++;
        this._scheduleSidecarSweep(SIDECAR_PRESSURE_SWEEP_MS);
    }

    _clearProfilePins() {
        this._activeProfilePins.clear();
        this._pinRevision++;
        this._pinsReady = false;
    }

    // One timer serves the periodic sweep and pressure. Pressure only brings
    // the next sweep forward, so a burst of departures costs one pass.
    _scheduleSidecarSweep(delay = SIDECAR_SWEEP_MS) {
        if (this._disposed || this._suspended || !this._materialDecodedLoaded) return;
        const due = performance.now() + delay;
        if (this._sidecarSweep && this._sidecarSweep.due <= due) return;
        this._cancelSidecarSweep();
        const sweep = { due, timer: null, idle: null };
        const run = () => {
            if (this._sidecarSweep !== sweep) return;
            this._sidecarSweep = null;
            if (this._pinsReady) this.evictUnpinnedOptionalSidecars();
            this._scheduleSidecarSweep();
        };
        sweep.timer = setTimeout(() => {
            if (typeof requestIdleCallback === 'function') {
                sweep.idle = requestIdleCallback(run, { timeout: 1000 });
            } else run();
        }, delay);
        sweep.timer?.unref?.();
        this._sidecarSweep = sweep;
    }

    _cancelSidecarSweep() {
        const sweep = this._sidecarSweep;
        if (!sweep) return;
        this._sidecarSweep = null;
        clearTimeout(sweep.timer);
        if (sweep.idle !== null && typeof cancelIdleCallback === 'function') cancelIdleCallback(sweep.idle);
    }

    /**
     * Release optional decoded sidecars no drawn villager or World art holds,
     * down to the high-water estimate. Runs on the sidecar sweep and never
     * changes a quality setting.
     */
    evictUnpinnedOptionalSidecars({
        highWaterEstimateBytes = OPTIONAL_SIDECAR_HIGH_WATER_ESTIMATE_BYTES,
    } = {}) {
        const candidates = [];
        if (this._warmStrip) {
            const images = Object.values(this._warmStrip.channels);
            candidates.push({
                key: 'strip-decode:' + this._warmStrip.id,
                estimateBytes: images.reduce((sum, image) => sum + image.width * image.height * 4, 0),
            });
        }
        for (const [channel, images] of this.companions) {
            for (const [id, image] of images) {
                candidates.push({
                    key: `companion:${channel}:${id}`,
                    estimateBytes: (image?.width || 0) * (image?.height || 0) * 4,
                    image,
                });
            }
        }
        for (const [id, strip] of this.actionStrips) {
            for (const [channel, image] of Object.entries(strip.channels)) {
                if (channel === 'albedo' || !image) continue;
                candidates.push({
                    key: `strip:${channel}:${id}`,
                    estimateBytes: image.width * image.height * 4,
                    image,
                });
            }
        }
        for (const [atlasKey, image] of this.atlasImages) {
            candidates.push({
                key: `atlas:${atlasKey}`,
                estimateBytes: (image?.width || 0) * (image?.height || 0) * 4,
                image,
            });
        }
        let residentEstimateBytes = candidates.reduce((sum, entry) => sum + entry.estimateBytes, 0);
        // Suspension temporarily has no rendering pins, but its committed
        // source generation is the only network-independent return path.
        if (this._suspended || this._loadPromise || this._materialLoadPromise
            || !shouldEvictAtHighWater(residentEstimateBytes, highWaterEstimateBytes)) {
            return { evicted: [], residentEstimateBytes };
        }
        const pinnedKeys = this._optionalSidecarPins();
        const evictable = new Set(unpinnedCacheKeys(candidates, pinnedKeys));
        const evicted = [];
        for (const entry of candidates) {
            if (!evictable.has(entry.key)) continue;
            const parts = entry.key.split(':');
            if (parts[0] === 'strip-decode') {
                this._releaseWarmStrip();
                evicted.push(entry.key);
                residentEstimateBytes -= entry.estimateBytes;
                if (!shouldEvictAtHighWater(residentEstimateBytes, highWaterEstimateBytes)) break;
                continue;
            }
            if (parts[0] === 'atlas') {
                const atlasId = parts.slice(1, -1).join(':');
                const atlas = this.manifest?.atlases?.find(item => item.id === atlasId);
                if (!atlas?.channels?.[parts.at(-1)] || !this.atlasMetadata.has(atlasId)) continue;
                this.atlasImages.delete(entry.key.slice('atlas:'.length));
            } else {
                const id = parts.slice(2).join(':');
                const source = this.getEntry(id);
                if (!source || this._characterLoads.has(id) || this._actionStripLoads.has(id)) continue;
                if (parts[0] === 'strip') {
                    const strip = this.actionStrips.get(id);
                    if (!companionPathFor(source, parts[1], strip.path)) continue;
                    strip.channels[parts[1]] = null;
                    strip.companionsPending = true;
                } else {
                    if (!sidecarPathForEntry(source, parts[1], this._pathFor(source))) continue;
                    this.companions.get(parts[1]).delete(id);
                }
            }
            this._releaseImage(entry.image);
            if (parts[0] !== 'strip') this._evictedOptionalEntries.set(entry.key, true);
            evicted.push(entry.key);
            residentEstimateBytes -= entry.estimateBytes;
            if (!shouldEvictAtHighWater(residentEstimateBytes, highWaterEstimateBytes)) break;
        }
        if (evicted.length) this._invalidateOptionalChannels(evicted);
        return { evicted, residentEstimateBytes: Math.max(0, residentEstimateBytes) };
    }

    _optionalSidecarPins() {
        const pins = new Set();
        // World draws have no character profile to retain their sources.
        // Evicting them would make the next draw request the same decode.
        for (const [channel, images] of this.companions) {
            for (const id of images.keys()) {
                if (!id.startsWith('agent.')) pins.add(`companion:${channel}:${id}`);
            }
        }
        const atlases = new Set();
        for (const atlas of this.manifest?.atlases || []) {
            if (atlas.ids?.some(id => !id.startsWith('agent.')) || /^world(?:[.-]|$)/.test(atlas.id)) {
                atlases.add(atlas.id);
            }
        }
        for (const id of this.bitmaps.keys()) {
            if (id.startsWith('agent.')) continue;
            const atlas = normalizeAtlasFrame(this.getEntry(id)?.atlasFrame)?.atlas;
            if (atlas) atlases.add(atlas);
        }
        for (const id of this._pinRanks().keys()) {
            pins.add(`strip-decode:${id}`);
            for (const channel of MATERIAL_CHANNELS) {
                if (channel === 'albedo') continue;
                pins.add(`companion:${channel}:${id}`);
                pins.add(`strip:${channel}:${id}`);
            }
            for (const channel of AUXILIARY_SIDECAR_CHANNELS) {
                pins.add(`companion:${channel}:${id}`);
            }
            const atlasId = normalizeAtlasFrame(this.getEntry(id)?.atlasFrame)?.atlas;
            if (atlasId) atlases.add(atlasId);
        }
        for (const atlasId of atlases) {
            for (const channel of MATERIAL_CHANNELS) pins.add(`atlas:${atlasId}:${channel}`);
        }
        return pins;
    }

    _reloadOptionalEntry(key) {
        if (this._disposed || this._suspended) return;
        if (!this._evictedOptionalEntries.has(key) || this._optionalReloads.has(key)) return;
        const parts = key.split(':');
        const generation = this._loadGeneration;
        this._optionalReloadController ||= new AbortController();
        const { signal } = this._optionalReloadController;
        let operation = null;
        if (parts[0] === 'companion') {
            const channel = parts[1];
            const id = parts.slice(2).join(':');
            const entry = this.getEntry(id);
            const path = entry && sidecarPathForEntry(entry, channel, this._pathFor(entry));
            if (entry && path) operation = this._loadCompanion(entry, channel, path, { signal, generation });
        } else {
            const atlasId = parts.slice(1, -1).join(':');
            const channel = parts.at(-1);
            const atlas = (this.manifest?.atlases || []).find((item) => item.id === atlasId);
            if (atlas) operation = this._reloadAtlasChannel(atlas, channel, { signal, generation });
        }
        if (!operation) return;
        const tracked = operation.catch(error => {
            if (!signal.aborted) console.warn('[AssetManager] optional reload failed:', key, error);
        }).finally(() => {
            if (this._optionalReloads.get(key) !== tracked) return;
            this._optionalReloads.delete(key);
            if (this._optionalEntryResident(key)) {
                this._evictedOptionalEntries.delete(key);
                this._invalidateOptionalChannels([key]);
            }
        });
        this._optionalReloads.set(key, tracked);
    }

    _optionalEntryResident(key) {
        const parts = key.split(':');
        if (parts[0] === 'companion') {
            return this.companions.get(parts[1])?.has(parts.slice(2).join(':')) || false;
        }
        return this.atlasImages.has(key.slice('atlas:'.length));
    }

    async _reloadAtlasChannel(atlas, channel, { signal, generation }) {
        const path = atlas?.channels?.[channel];
        const metadata = this.atlasMetadata.get(atlas?.id);
        if (!path || !metadata) return;
        const { img, ok, reason } = await this._loadOptionalImage(path, { signal });
        if (!this._canCommitLoad(signal, generation)) {
            this._releaseImage(img);
            return;
        }
        if (
            !ok
            || !img
            || Number(metadata.width) !== img.width
            || Number(metadata.height) !== img.height
        ) {
            if (img) this._releaseImage(img);
            this._recordOptionalMiss({
                id: atlas.id,
                channel,
                path,
                reason: reason || `dimension ${img?.width}x${img?.height} != metadata ${metadata.width}x${metadata.height}`,
            });
            return;
        }
        this.atlasImages.set(`${atlas.id}:${channel}`, img);
    }

    _releaseInteractionArt() {
        for (const outline of this.outlines.values()) {
            if (outline && typeof outline === 'object' && 'width' in outline && 'height' in outline) {
                outline.width = 0;
                outline.height = 0;
            }
        }
        this.alphaMasks.clear();
        this.outlines.clear();
    }

    _releaseDecodedEntries() {
        this._releaseInteractionArt();
        this._interactionArtIds.clear();
        for (const bitmap of this.bitmaps.values()) {
            if (typeof bitmap?.close === 'function') {
                try { bitmap.close(); } catch { /* best-effort ImageBitmap release */ }
            } else if (
                typeof HTMLCanvasElement !== 'undefined'
                && bitmap instanceof HTMLCanvasElement
            ) {
                bitmap.width = 0;
                bitmap.height = 0;
            }
        }
        for (const group of this._stripGroups.values()) this._releaseGroup(group);
        this._stripGroups.clear();
        this._releaseWarmStrip();
        this._stripFailures.clear();
        this._stripSizes.clear();
        this._stripGroupBytes = 0;
        for (const id of [...this.actionStrips.keys()]) this._releaseActionStrip(id);
        this._actionStripLoads.clear();
        this.bitmaps.clear();
        this.harborMirrorColumns = null;
        this.forgeWindHeights = null;
        this.alphaMasks.clear();
        this.dimensions.clear();
        this.anchors.clear();
        this.outlines.clear();
        this.missing.clear();
        this._characterFailures.clear();
        this._loadMisses.length = 0;
        this._releaseMaterialEntries();
    }

    _releaseMaterialEntries() {
        for (const channel of this.companions.values()) {
            for (const image of channel.values()) this._releaseImage(image);
            channel.clear();
        }
        for (const image of this.atlasImages.values()) this._releaseImage(image);
        this.atlasImages.clear();
        this.atlasMetadata.clear();
        this._optionalLoadMisses.length = 0;
        this._evictedOptionalEntries.clear();
        this._optionalReloads.clear();
        this._materialDecodedLoaded = false;
        this._invalidateDerivedArt();
    }

    _releaseImage(image) {
        if (typeof image?.close === 'function') {
            try { image.close(); } catch { /* best-effort ImageBitmap release */ }
        } else if (
            typeof HTMLCanvasElement !== 'undefined'
            && image instanceof HTMLCanvasElement
        ) {
            image.width = 0;
            image.height = 0;
        }
    }

    dispose() {
        if (this._disposed) return;
        this._disposed = true;
        this._suspended = true;
        this._decodedLoaded = false;
        this._loadGeneration++;
        this._loadController?.abort?.();
        this._materialLoadController?.abort?.();
        this._abortDemandLoads();
        this._invalidateDerivedArt();
        this._releaseDecodedEntries();
        this._entryById.clear();
        this._entriesCache = null;
        this.manifest = null;
        this.palettes = null;
        this.assetVersion = null;
        this._materialAssetsEnabled = false;
        this._requestedCharacterIds.clear();
        this._clearProfilePins();
        this._unregisterResourceEstimates?.();
        this._unregisterResourceEstimates = null;
    }
}
