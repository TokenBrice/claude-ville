import { finite } from '../../../domain/utils/ColorMath.js';
import { finishAgentLayerFrame, agentPaletteLut, canvasOverflowRecord } from '../AgentLayerRecords.js';
import { WALK_FRAMES, IDLE_FRAMES } from '../SpriteSheet.js';

// B.2 — the agent atlases are CPU-backed. Their sources (composed and LOD
// sheets, sidecars, strips) are CPU canvases or images, so a GPU-backed atlas
// made Chrome keep a GPU copy of every source it ever drew (~2.6 MB per
// composed sheet, 1.5 MB per LOD sheet in the GPU process), and its sub-rect
// texture patches read the GPU canvas back. The context is bound here, with
// the attribute, before any other getContext call can pick the backing.
export function createAgentAtlasCanvas() {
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
