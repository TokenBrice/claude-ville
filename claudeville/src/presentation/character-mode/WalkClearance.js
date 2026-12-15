import { MAP_SIZE } from '../../config/constants.js';
import { inVillageMasonry } from '../../config/townPlan.js';
import { TILE_HALF_HEIGHT, TILE_HALF_WIDTH } from './Projection.js';

// Continuous clearance around building footprints, walk exclusions, masonry
// and shoreline curves. Replaces nearest-tile Math.round() walkability checks
// so steering, bridge lane offsets and arrival fans cannot intrude into walls,
// steps or river water.
export const FOOTPRINT_CLEARANCE_PAD = 0.25;
export const COAST_CLEARANCE_SD = -0.15;

function buildingOrigin(building) {
    const x0 = Number(building?.position?.tileX ?? building?.x);
    const y0 = Number(building?.position?.tileY ?? building?.y);
    const width = Math.max(1, Math.floor(Number(building?.width) || 1));
    const height = Math.max(1, Math.floor(Number(building?.height) || 1));
    return { x0, y0, width, height };
}

function normalizeRects(building, rawRects) {
    if (!Array.isArray(rawRects) || !rawRects.length) return [];
    const { x0: bx, y0: by } = buildingOrigin(building);
    const out = [];
    for (const rect of rawRects) {
        if (!rect || typeof rect !== 'object') continue;
        if (Number.isFinite(rect.x0) && Number.isFinite(rect.y0)
            && Number.isFinite(rect.x1) && Number.isFinite(rect.y1)) {
            out.push({ x0: rect.x0, y0: rect.y0, x1: rect.x1, y1: rect.y1 });
            continue;
        }
        const rx = Number.isFinite(rect.x) ? Math.floor(rect.x) : Math.floor(bx + (Number(rect.dx) || 0));
        const ry = Number.isFinite(rect.y) ? Math.floor(rect.y) : Math.floor(by + (Number(rect.dy) || 0));
        const w = Math.max(1, Math.floor(Number(rect.width) || 1));
        const h = Math.max(1, Math.floor(Number(rect.height) || 1));
        out.push({ x0: rx, y0: ry, x1: rx + w - 1, y1: ry + h - 1 });
    }
    return out;
}

function buildingOpenFloors(building) {
    if (typeof building?.openFloorRects === 'function') return building.openFloorRects();
    return normalizeRects(building, building?.openFloor);
}

function buildingWalkExclusions(building) {
    if (typeof building?.walkExclusionRects === 'function') return building.walkExclusionRects();
    return normalizeRects(building, building?.walkExclusion);
}

/**
 * Returns minimal solid (non-openFloor) integer-tile rectangles `{ x0, y0, x1, y1 }`
 * (half-open `[x0, x1) × [y0, y1)`) for a building footprint.
 */
function extractSolidBuildingBoxes(building) {
    const { x0, y0, width, height } = buildingOrigin(building);
    if (!Number.isFinite(x0) || !Number.isFinite(y0)) return [];
    const openFloors = buildingOpenFloors(building);
    if (!openFloors.length) {
        return [{ x0, y0, x1: x0 + width, y1: y0 + height }];
    }
    const isOpen = (ix, iy) => openFloors.some((r) => ix >= r.x0 && ix <= r.x1 && iy >= r.y0 && iy <= r.y1);
    const rows = [];
    for (let dy = 0; dy < height; dy++) {
        const iy = y0 + dy;
        let runStart = -1;
        for (let dx = 0; dx <= width; dx++) {
            const solid = dx < width && !isOpen(x0 + dx, iy);
            if (solid && runStart < 0) {
                runStart = x0 + dx;
            } else if (!solid && runStart >= 0) {
                rows.push({ x0: runStart, y0: iy, x1: x0 + dx, y1: iy + 1 });
                runStart = -1;
            }
        }
    }
    // Merge adjacent rows with identical horizontal spans.
    const merged = [];
    for (const row of rows) {
        const prev = merged.find((box) => box.x0 === row.x0 && box.x1 === row.x1 && box.y1 === row.y0);
        if (prev) prev.y1 = row.y1;
        else merged.push(row);
    }
    return merged;
}

function toBuildingList(buildings) {
    if (!buildings) return [];
    if (Array.isArray(buildings)) return buildings;
    if (typeof buildings.values === 'function') return Array.from(buildings.values());
    return [];
}

function coastExceedsLimit(coast, tx, ty, limit) {
    const signed = coast.signed;
    if (signed && Number.isFinite(coast.grid)) {
        const sub = coast.sub;
        const pad = coast.pad;
        const n = coast.grid;
        const max = n - 1.001;
        let gx = (tx + 0.5 + pad) * sub - 0.5;
        let gy = (ty + 0.5 + pad) * sub - 0.5;
        if (gx < 0) gx = 0; else if (gx > max) gx = max;
        if (gy < 0) gy = 0; else if (gy > max) gy = max;
        const x0 = gx | 0;
        const y0 = gy | 0;
        const fx = gx - x0;
        const fy = gy - y0;
        const i = y0 * n + x0;
        const top = signed[i] + (signed[i + 1] - signed[i]) * fx;
        const bottom = signed[i + n] + (signed[i + n + 1] - signed[i + n]) * fx;
        return top + (bottom - top) * fy > limit;
    }
    return typeof coast.signedDistance === 'function' && coast.signedDistance(tx, ty) > limit;
}

// Compact per-tile spans of box offsets. Clamp the lookup as well as
// the build so even probes just outside the map get the exact edge test.
function indexBoxes(boxes, inclusive) {
    const cell = value => Math.max(0, Math.min(MAP_SIZE - 1, Math.floor(value)));
    const starts = new Uint32Array(MAP_SIZE * MAP_SIZE + 1);
    function visitCells(visit) {
        for (let i = 0; i < boxes.length; i += 4) {
            const right = cell(boxes[i + 2]);
            const bottom = cell(boxes[i + 3]);
            for (let y = cell(boxes[i + 1]); y <= bottom; y++) {
                for (let x = cell(boxes[i]); x <= right; x++) visit(y * MAP_SIZE + x, i);
            }
        }
    }
    visitCells(key => starts[key + 1]++);
    for (let i = 1; i < starts.length; i++) starts[i] += starts[i - 1];
    const offsets = new Uint32Array(starts[starts.length - 1]);
    const cursor = starts.slice();
    visitCells((key, i) => { offsets[cursor[key]++] = i; });
    return (tx, ty) => {
        const key = cell(ty) * MAP_SIZE + cell(tx);
        for (let j = starts[key]; j < starts[key + 1]; j++) {
            const i = offsets[j];
            if (tx >= boxes[i] && ty >= boxes[i + 1] && (inclusive
                ? tx <= boxes[i + 2] && ty <= boxes[i + 3]
                : tx < boxes[i + 2] && ty < boxes[i + 3])) return true;
        }
        return false;
    };
}

/**
 * Precomputes flat typed-array clearance boxes and a walkable-bridge bitmask
 * so per-step continuous walkability checks allocate nothing at runtime.
 */
export function createWalkClearance({
    buildings = null,
    bridgeTiles = null,
    pathfinder = null,
    getCoastField = null,
    pad = FOOTPRINT_CLEARANCE_PAD,
    coastSdLimit = COAST_CLEARANCE_SD,
} = {}) {
    const buildingList = toBuildingList(buildings);
    const padded = [];
    const strict = [];
    for (const building of buildingList) {
        const solidBoxes = extractSolidBuildingBoxes(building);
        for (const box of solidBoxes) {
            // Solid tiles `[x0..x1-1] × [y0..y1-1]` occupy `[x0-0.5, x1-0.5] × [y0-0.5, y1-0.5]`,
            // padded outward by `pad`.
            padded.push(
                box.x0 - 0.5 - pad,
                box.y0 - 0.5 - pad,
                box.x1 - 0.5 + pad,
                box.y1 - 0.5 + pad,
            );
            // Also guard the strict half-open footprint `[x0, x1) × [y0, y1)` so open-front
            // buildings without a front walkExclusion (e.g. Harbor's quay apron) never admit
            // positions inside their wall footprint.
            strict.push(box.x0, box.y0, box.x1, box.y1);
        }
        for (const rect of buildingWalkExclusions(building)) {
            padded.push(
                rect.x0 - 0.5 - pad,
                rect.y0 - 0.5 - pad,
                rect.x1 + 0.5 + pad,
                rect.y1 + 0.5 + pad,
            );
        }
    }

    const paddedBoxes = Float32Array.from(padded);
    const strictBoxes = Float32Array.from(strict);
    const bridgeMask = new Uint8Array(MAP_SIZE * MAP_SIZE);
    const walkableBridges = [];
    if (bridgeTiles && typeof bridgeTiles.entries === 'function') {
        for (const [key, info] of bridgeTiles.entries()) {
            if (!info || info.walkable === false) continue;
            const comma = key.indexOf(',');
            if (comma < 0) continue;
            const bx = Number(key.slice(0, comma));
            const by = Number(key.slice(comma + 1));
            if (bx >= 0 && by >= 0 && bx < MAP_SIZE && by < MAP_SIZE) {
                bridgeMask[by * MAP_SIZE + bx] = 1;
                walkableBridges.push([bx, by, info]);
            }
        }
    }

    // Continuous ramp corridors connecting each walkable non-dock bridge deck
    // tile to its adjacent walkable land landing along the span axis so stair
    // seams (e.g. y in [22.35, 22.49] and [25.51, 25.59]) are exempt from coast
    // SD without leaking across ±0.5 onto off-bridge neighbor tiles or corner
    // water (bridge lanes reach at most ±0.28 tile at laneOffsetPx = 8).
    const BRIDGE_RAMP_HALF_WIDTH = 0.35;
    const bridgeRamps = [];
    const seenRampBoxes = new Set();
    for (const [bx, by, info] of walkableBridges) {
        if (info.kind === 'dock') continue;
        const orientation = typeof info.orientation === 'string' ? info.orientation.toUpperCase() : '';
        let ax = 0;
        let ay = 0;
        if (orientation === 'NS') {
            ay = 1;
        } else if (orientation === 'EW') {
            ax = 1;
        } else {
            continue;
        }
        for (const dir of [-1, 1]) {
            const lx = bx + ax * dir;
            const ly = by + ay * dir;
            if (lx < 0 || ly < 0 || lx >= MAP_SIZE || ly >= MAP_SIZE) continue;
            if (bridgeMask[ly * MAP_SIZE + lx] === 1) continue;
            if (pathfinder && !pathfinder.isWalkable(lx, ly)) continue;
            const x0 = ax === 0 ? bx - BRIDGE_RAMP_HALF_WIDTH : Math.min(bx, lx);
            const y0 = ax === 0 ? Math.min(by, ly) : by - BRIDGE_RAMP_HALF_WIDTH;
            const x1 = ax === 0 ? bx + BRIDGE_RAMP_HALF_WIDTH : Math.max(bx, lx);
            const y1 = ax === 0 ? Math.max(by, ly) : by + BRIDGE_RAMP_HALF_WIDTH;
            const boxKey = `${x0},${y0},${x1},${y1}`;
            if (seenRampBoxes.has(boxKey)) continue;
            seenRampBoxes.add(boxKey);
            bridgeRamps.push(x0, y0, x1, y1);
        }
    }
    const bridgeRampBoxes = Float32Array.from(bridgeRamps);

    const inPadded = indexBoxes(paddedBoxes, true);
    const inStrict = indexBoxes(strictBoxes, false);
    const isInBridgeRamp = indexBoxes(bridgeRampBoxes, true);

    function isTileClearOfBuildings(tx, ty) {
        return !inPadded(tx, ty) && !inStrict(tx, ty);
    }

    function isTileClear(tx, ty) {
        if (!Number.isFinite(tx) || !Number.isFinite(ty)) return false;
        const rx = Math.round(tx);
        const ry = Math.round(ty);
        if (pathfinder && !pathfinder.isWalkable(rx, ry)) return false;
        if (inVillageMasonry(tx, ty)) return false;
        if (!isTileClearOfBuildings(tx, ty)) return false;
        const onBridge = (rx >= 0 && ry >= 0 && rx < MAP_SIZE && ry < MAP_SIZE
            && bridgeMask[ry * MAP_SIZE + rx] === 1)
            || isInBridgeRamp(tx, ty);
        if (!onBridge && typeof getCoastField === 'function') {
            const coast = getCoastField();
            if (coast && coastExceedsLimit(coast, tx, ty, coastSdLimit)) {
                return false;
            }
        }
        return true;
    }

    function isWorldClear(wx, wy) {
        const tx = (wx / TILE_HALF_WIDTH + wy / TILE_HALF_HEIGHT) * 0.5;
        const ty = (wy / TILE_HALF_HEIGHT - wx / TILE_HALF_WIDTH) * 0.5;
        return isTileClear(tx, ty);
    }

    return {
        pad,
        coastSdLimit,
        paddedBoxes,
        strictBoxes,
        bridgeMask,
        bridgeRampBoxes,
        isTileClearOfBuildings,
        isTileClear,
        isWorldClear,
    };
}
