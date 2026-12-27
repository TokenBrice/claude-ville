// Mirror up to twelve nearby bodies about the first exposed water below their feet.
// The ground band and the resident water mask clip the duplicate behind the scene.

import { COAST_FIELD_FLAGS, getCoastField, MAX_CONTACT_GAP } from './CoastBake.js';
import { effectBudgetMode } from './gpu/GpuWorldPolicy.js';

const BODY_REFLECTION_CAP = 12;
const { water, covered } = COAST_FIELD_FLAGS;
const AGENT_PREFIX = 'agent:';

// The coast field at 32 world px a block: DRY means no body standing in the
// block can find open water within MAX_CONTACT_GAP below its feet, so an
// inland body costs one lookup. Blocks classify on first use, once per field
// bake (a bake never rewrites its array).
const BLOCK_SHIFT = 4;
const BLOCK_CELLS = 1 << BLOCK_SHIFT;
// Field rows a contact gap can reach past the feet row, plus one for rounding.
const GAP_ROWS = Math.ceil(MAX_CONTACT_GAP / 2) + 1;
const BLOCK_DRY = 1;
const BLOCK_WET = 2;
const _blocks = { coastField: null, cols: 0, states: null };

// Scratch, reused every frame and emptied before returning.
const _coastal = new Map();
const _candidatePool = [];
const _present = [];
const _twinRecords = [];
const _twinCandidates = [];
const _reflections = [];

function byDistance(a, b) {
    return a.distance - b.distance;
}

function blockIsDry(field, col, row) {
    const blockCols = Math.ceil(field.cols / BLOCK_CELLS);
    if (_blocks.coastField !== field.coastField || _blocks.cols !== field.cols) {
        _blocks.coastField = field.coastField;
        _blocks.cols = field.cols;
        _blocks.states = new Uint8Array(blockCols * Math.ceil(field.rows / BLOCK_CELLS));
    }
    const blockCol = col >> BLOCK_SHIFT;
    const blockRow = row >> BLOCK_SHIFT;
    const block = blockRow * blockCols + blockCol;
    let state = _blocks.states[block];
    if (!state) {
        state = BLOCK_DRY;
        const { cols, rows, coastField } = field;
        const lastRow = Math.min(rows, ((blockRow + 1) << BLOCK_SHIFT) + GAP_ROWS);
        const lastCol = Math.min(cols, (blockCol + 1) << BLOCK_SHIFT);
        for (let r = blockRow << BLOCK_SHIFT; r < lastRow && state === BLOCK_DRY; r++) {
            for (let c = blockCol << BLOCK_SHIFT; c < lastCol; c++) {
                if ((coastField[(r * cols + c) * 2 + 1] & (water | covered)) !== water) continue;
                state = BLOCK_WET;
                break;
            }
        }
        _blocks.states[block] = state;
    }
    return state === BLOCK_DRY;
}

// World px from the feet down to the first exposed water, or -1 past reach.
function contactGap(field, coast, x, y) {
    if (!field) {
        for (let gap = 0; gap <= MAX_CONTACT_GAP; gap++) {
            if (coast.signedDistanceAtWorld(x, y + gap) > 0) return gap;
        }
        return -1;
    }
    const { cols, rows, coastField } = field;
    const col = Math.floor((x - field.x) / 2);
    const feetRow = Math.floor((y - field.y) / 2);
    if (col < 0 || col >= cols || feetRow >= rows || feetRow < -GAP_ROWS) return -1;
    if (feetRow >= 0 && blockIsDry(field, col, feetRow)) return -1;
    for (let gap = 0; gap <= MAX_CONTACT_GAP; gap++) {
        const row = Math.floor((y + gap - field.y) / 2);
        if (row >= 0 && row < rows
            && (coastField[(row * cols + col) * 2 + 1] & (water | covered)) === water) return gap;
    }
    return -1;
}

// Bodies within reach of open water, by agent id: one pass over the sprites.
function collectCoastalBodies(renderer, coast) {
    const field = renderer._coastBake?.waterFields;
    const cx = Number(renderer.camera?.x) || 0;
    const cy = Number(renderer.camera?.y) || 0;
    for (const [agentId, sprite] of renderer.agentSprites) {
        if (!sprite || !Number.isFinite(sprite.x) || !Number.isFinite(sprite.y)) continue;
        const gap = contactGap(field, coast, sprite.x, sprite.y);
        if (gap < 0) continue;
        const index = _coastal.size;
        const candidate = _candidatePool[index]
            || (_candidatePool[index] = { sprite: null, gap: 0, distance: 0, present: false, chosen: false });
        candidate.sprite = sprite;
        candidate.gap = gap;
        candidate.distance = Math.hypot(sprite.x - cx, sprite.y - cy);
        candidate.present = false;
        candidate.chosen = false;
        _coastal.set(agentId, candidate);
    }
}

function candidateFor(record) {
    const id = record.id;
    if (typeof id !== 'string' || !id.startsWith(AGENT_PREFIX)) return undefined;
    if (record.stableKey) return _coastal.get(record.stableKey);
    const end = id.indexOf(':', AGENT_PREFIX.length);
    return _coastal.get(end < 0 ? id.slice(AGENT_PREFIX.length) : id.slice(AGENT_PREFIX.length, end));
}

function reflectionTwin(record, { sprite, gap }) {
    // Crop the cell to the feet row so the mirror axis is the ground line.
    // A body lifted onto a bridge deck is drawn `lift` px up: crop at its
    // drawn feet and move the twin down twice the lift, so it mirrors
    // about the water under the body, not about the deck it stands on.
    const lift = Math.round(Math.max(0, Number(sprite._currentBridgeLift?.()) || 0));
    const height = Math.max(1, Math.min(record.height, Math.round(sprite.y - lift - record.y) + 1));
    // A fresh copy, not a pooled one: optional fields differ between layers
    // and must never leak from another body's twin. The cap bounds these.
    return {
        ...record,
        id: `ground:reflect:${record.id}`,
        // Separate hats and weapons share the body’s waterline.
        y: 2 * gap + (record.sharedLayer ? 2 * (sprite.y + 1 - height) - record.y : record.y + 2 * lift),
        height,
        sh: record.sh * height / record.height,
        reflect: true,
        writesDepth: false,
        depthSortY: null,
        footY: -1,
        frontCornerX: 0,
        frontCornerY: -1,
        ownerSlot: 0,
        emissive: 0,
        occluder: 0,
        // Indexed albedo needs the color code even on the water twin.
        sidecarKey: record.recolorIndex ? record.sidecarKey : '',
        materialSource: record.recolorIndex ? record.materialSource : null,
        emissiveSource: null,
        occluderSource: null,
    };
}

function buildReflections(records) {
    // Only bodies drawn this frame compete for the cap, in record order on a tie.
    for (let index = 0; index < records.length; index++) {
        const record = records[index];
        const candidate = candidateFor(record);
        if (!candidate) continue;
        if (!candidate.present) {
            candidate.present = true;
            _present.push(candidate);
        }
        _twinRecords.push(record);
        _twinCandidates.push(candidate);
    }
    if (_present.length > BODY_REFLECTION_CAP) _present.sort(byDistance);
    const chosen = Math.min(_present.length, BODY_REFLECTION_CAP);
    for (let index = 0; index < chosen; index++) _present[index].chosen = true;
    for (let index = 0; index < _twinRecords.length; index++) {
        const record = _twinRecords[index];
        const candidate = _twinCandidates[index];
        if (!candidate.chosen || !(record.height > 0) || !(record.sh > 0)) continue;
        _reflections.push(reflectionTwin(record, candidate));
    }
}

// Ground band: after terrain and the leading ground records, before any
// standing record, so every body, hull and wall paints over them.
function groundBandEnd(records) {
    let at = 0;
    while (at < records.length) {
        const id = records[at].id;
        if (id !== 'terrain:static' && !(typeof id === 'string' && id.startsWith('ground:'))) break;
        at++;
    }
    return at;
}

/**
 * Add the frame's reflect twins to the painter-ordered `records`. Returns
 * `records` itself when no body stands at the water, else a new list.
 */
export function insertBodyReflectionRecords(renderer, records) {
    if (!records?.length || !renderer?.agentSprites?.size) return records;
    if (effectBudgetMode('bodyReflections', renderer.gpuWorld?._compositeQualityLevel ?? 0) !== 'on') return records;
    const coast = renderer._coastField || renderer.coastField || getCoastField(renderer);
    if (!coast?.signedDistanceAtWorld) return records;
    collectCoastalBodies(renderer, coast);
    if (!_coastal.size) return records;
    buildReflections(records);
    let merged = records;
    if (_reflections.length) {
        const at = groundBandEnd(records);
        merged = records.slice(0, at).concat(_reflections, records.slice(at));
    }
    // Hold no sprite or record past the frame.
    for (let index = 0; index < _coastal.size; index++) _candidatePool[index].sprite = null;
    _coastal.clear();
    _present.length = 0;
    _twinRecords.length = 0;
    _twinCandidates.length = 0;
    _reflections.length = 0;
    return merged;
}
