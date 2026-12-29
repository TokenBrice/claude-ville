// W5-C — min-cost visit slot assignment. The HUD auction remains available
// through this entry point for callers that share the overlay grid.
export {
    OVERLAY_GRID_CELL, OVERLAY_LAYER_PLAQUE, OVERLAY_LAYER_ATTENTION, OVERLAY_LAYER_THOUGHT,
    ATTENTION_GROUP_RADIUS, LABEL_MAX_SPEAKERS, LABEL_MAX_CANDIDATES,
    LABEL_AUCTION_EPSILON, LABEL_AUCTION_MAX_ITERS, LABEL_STICKY_BONUS, LABEL_BOUNDS_PENALTY,
    OverlayOccupancyGrid, getAttentionWordWidth, computeAttentionPlateWidth,
    clusterAttentionBeacons, reserveAttentionPlates, solveLabelAuction,
} from './OverlayLabelAuction.js';

export const SLOT_HUNGARIAN_MAX = 12;
export const SLOT_AUCTION_EPSILON = 0.5;
const SLOT_AUCTION_MAX_ITERS = 4096;
export const SLOT_FLOW_WEIGHT = 4.0;
export const SLOT_OVERFLOW_PENALTY = 35;
export const SLOT_HYSTERESIS_FACTOR = 0.15;
const BIG_COST = 1e12;

/**
 * Exact §3.2 visit slot cost formula with 15% hysteresis discount.
 */
export function buildVisitSlotCost({
    flowCost = 0,
    overflow = false,
    relatedClusterBonus = 0,
    facingMatchBonus = 0,
    isCurrentSlot = false,
    bestAltCost = 0,
} = {}) {
    return (Number(flowCost) || 0) * SLOT_FLOW_WEIGHT
        + (overflow ? SLOT_OVERFLOW_PENALTY : 0)
        - (Number(relatedClusterBonus) || 0)
        - (Number(facingMatchBonus) || 0)
        - (isCurrentSlot ? SLOT_HYSTERESIS_FACTOR * (Number(bestAltCost) || 0) : 0);
}

// Reusable pre-allocated typed arrays for exact Hungarian solver (<= 12 x 12).
const HUNGARIAN_CAP = SLOT_HUNGARIAN_MAX + 2;
const hungarianScratch = {
    u: new Float64Array(HUNGARIAN_CAP),
    v: new Float64Array(HUNGARIAN_CAP),
    minv: new Float64Array(HUNGARIAN_CAP),
    p: new Int32Array(HUNGARIAN_CAP),
    way: new Int32Array(HUNGARIAN_CAP),
    used: new Uint8Array(HUNGARIAN_CAP),
};

// Reusable pre-allocated typed arrays for > 12 deterministic ε-auction.
const INITIAL_AUCTION_CAP = 256;
const auctionScratch = {
    cap: INITIAL_AUCTION_CAP,
    price: new Float64Array(INITIAL_AUCTION_CAP),
    objOwner: new Int32Array(INITIAL_AUCTION_CAP),
    bidderObj: new Int32Array(INITIAL_AUCTION_CAP),
    queue: new Int32Array(INITIAL_AUCTION_CAP * 2),
    outDefault: new Int32Array(INITIAL_AUCTION_CAP),
};

function ensureAuctionCapacity(maxDim) {
    if (maxDim <= auctionScratch.cap) return;
    let nextCap = auctionScratch.cap;
    while (nextCap < maxDim) nextCap *= 2;
    auctionScratch.cap = nextCap;
    auctionScratch.price = new Float64Array(nextCap);
    auctionScratch.objOwner = new Int32Array(nextCap);
    auctionScratch.bidderObj = new Int32Array(nextCap);
    auctionScratch.queue = new Int32Array(nextCap * 2);
    auctionScratch.outDefault = new Int32Array(nextCap);
}

function readCost(costMatrix, is2D, numSlots, agentIdx, slotIdx) {
    const raw = is2D
        ? costMatrix[agentIdx][slotIdx]
        : costMatrix[agentIdx * numSlots + slotIdx];
    return Number.isFinite(raw) ? raw : BIG_COST;
}

function solveHungarian(costMatrix, is2D, numAgents, numSlots, outAssignment) {
    const transposed = numAgents > numSlots;
    const rows = transposed ? numSlots : numAgents;
    const cols = transposed ? numAgents : numSlots;

    const u = hungarianScratch.u;
    const v = hungarianScratch.v;
    const minv = hungarianScratch.minv;
    const p = hungarianScratch.p;
    const way = hungarianScratch.way;
    const used = hungarianScratch.used;

    for (let i = 0; i <= rows; i++) u[i] = 0;
    for (let j = 0; j <= cols; j++) {
        v[j] = 0;
        p[j] = 0;
        way[j] = 0;
    }

    for (let i = 1; i <= rows; i++) {
        p[0] = i;
        let j0 = 0;
        for (let j = 0; j <= cols; j++) {
            minv[j] = Infinity;
            used[j] = 0;
        }

        do {
            used[j0] = 1;
            const i0 = p[j0];
            let delta = Infinity;
            let j1 = 0;

            for (let j = 1; j <= cols; j++) {
                if (used[j]) continue;
                const c = transposed
                    ? readCost(costMatrix, is2D, numSlots, j - 1, i0 - 1)
                    : readCost(costMatrix, is2D, numSlots, i0 - 1, j - 1);
                const cur = c - u[i0] - v[j];
                if (cur < minv[j]) {
                    minv[j] = cur;
                    way[j] = j0;
                }
                if (minv[j] < delta) {
                    delta = minv[j];
                    j1 = j;
                }
            }

            if (j1 === 0) break;

            for (let j = 0; j <= cols; j++) {
                if (used[j]) {
                    u[p[j]] += delta;
                    v[j] -= delta;
                } else {
                    minv[j] -= delta;
                }
            }
            j0 = j1;
        } while (p[j0] !== 0);

        while (j0 !== 0) {
            const j1 = way[j0];
            p[j0] = p[j1];
            j0 = j1;
        }
    }

    for (let i = 0; i < numAgents; i++) outAssignment[i] = -1;
    for (let j = 1; j <= cols; j++) {
        const row = p[j];
        if (row <= 0) continue;
        const agentIdx = transposed ? (j - 1) : (row - 1);
        const slotIdx = transposed ? (row - 1) : (j - 1);
        const raw = is2D
            ? costMatrix[agentIdx][slotIdx]
            : costMatrix[agentIdx * numSlots + slotIdx];
        outAssignment[agentIdx] = Number.isFinite(raw) ? slotIdx : -1;
    }
    return outAssignment;
}

function solveEpsilonAuction(costMatrix, is2D, numAgents, numSlots, outAssignment, epsilon, maxIters) {
    const transposed = numAgents > numSlots;
    const bidders = transposed ? numSlots : numAgents;
    const objects = transposed ? numAgents : numSlots;
    ensureAuctionCapacity(objects);

    const price = auctionScratch.price;
    const objOwner = auctionScratch.objOwner;
    const bidderObj = auctionScratch.bidderObj;
    const queue = auctionScratch.queue;
    const qCap = queue.length;

    // Single-phase Bertsekas forward auction at exact `epsilon`:
    // Maintains the asymmetric complementary-slackness invariant that every
    // unassigned object retains price === 0, guaranteeing totalCost <= opt + bidders * eps.
    for (let j = 0; j < objects; j++) {
        price[j] = 0;
        objOwner[j] = -1;
    }
    let qHead = 0;
    let qTail = 0;
    for (let i = 0; i < bidders; i++) {
        bidderObj[i] = -1;
        queue[qTail] = i;
        qTail = (qTail + 1) % qCap;
    }

    let totalBids = 0;
    const bidLimit = Math.max(maxIters, bidders * objects * 32);

    while (qHead !== qTail && totalBids < bidLimit) {
        const bidder = queue[qHead];
        qHead = (qHead + 1) % qCap;
        totalBids++;

        let bestObj = -1;
        let bestNet = Infinity;
        let secondNet = Infinity;

        for (let j = 0; j < objects; j++) {
            const c = transposed
                ? readCost(costMatrix, is2D, numSlots, j, bidder)
                : readCost(costMatrix, is2D, numSlots, bidder, j);
            const net = c + price[j];
            if (net < bestNet) {
                secondNet = bestNet;
                bestNet = net;
                bestObj = j;
            } else if (net < secondNet) {
                secondNet = net;
            }
        }

        if (bestObj < 0) continue;
        const bidInc = objects > 1 && Number.isFinite(secondNet)
            ? (secondNet - bestNet) + epsilon
            : epsilon;
        price[bestObj] += bidInc;

        const prevOwner = objOwner[bestObj];
        if (prevOwner !== -1) {
            bidderObj[prevOwner] = -1;
            queue[qTail] = prevOwner;
            qTail = (qTail + 1) % qCap;
        }
        objOwner[bestObj] = bidder;
        bidderObj[bidder] = bestObj;
    }

    // Safety completion: if a pathological input hits bidLimit, assign any
    // remaining unassigned bidders greedily to lowest-cost free objects.
    for (let i = 0; i < bidders; i++) {
        if (bidderObj[i] !== -1) continue;
        let bestObj = -1;
        let bestCost = Infinity;
        for (let j = 0; j < objects; j++) {
            if (objOwner[j] !== -1) continue;
            const c = transposed
                ? readCost(costMatrix, is2D, numSlots, j, i)
                : readCost(costMatrix, is2D, numSlots, i, j);
            if (c < bestCost) {
                bestCost = c;
                bestObj = j;
            }
        }
        if (bestObj !== -1) {
            objOwner[bestObj] = i;
            bidderObj[i] = bestObj;
        }
    }

    for (let i = 0; i < numAgents; i++) outAssignment[i] = -1;
    for (let i = 0; i < bidders; i++) {
        const j = bidderObj[i];
        if (j < 0) continue;
        const agentIdx = transposed ? j : i;
        const slotIdx = transposed ? i : j;
        const raw = is2D
            ? costMatrix[agentIdx][slotIdx]
            : costMatrix[agentIdx * numSlots + slotIdx];
        outAssignment[agentIdx] = Number.isFinite(raw) ? slotIdx : -1;
    }
    return outAssignment;
}

/**
 * Min-cost slot assignment solver.
 *
 * Uses exact O(n^3) Hungarian / Jonker-Volgenant when `max(numAgents, numSlots) <= 12`
 * and deterministic Bertsekas ε-auction (`ε = 0.5`) when `> 12`.
 *
 * `costMatrix` may be a flat row-major TypedArray/Array of length `numAgents * numSlots`
 * or a 2D array `costMatrix[agent][slot]`.
 * Writes assigned slot indices (`0..numSlots-1`, or `-1` if unassigned) into
 * `outAssignment` and returns it.
 */
export function solveSlotAssignment(
    costMatrix,
    numAgents,
    numSlots,
    outAssignment = null,
    options = null,
) {
    const m = Math.max(0, numAgents | 0);
    const n = Math.max(0, numSlots | 0);
    ensureAuctionCapacity(Math.max(m, n, 1));
    const out = outAssignment || auctionScratch.outDefault;

    for (let i = 0; i < m; i++) out[i] = -1;
    if (m === 0 || n === 0 || !costMatrix) return out;

    const is2D = Array.isArray(costMatrix[0]) || ArrayBuffer.isView(costMatrix[0]);
    const maxDim = m > n ? m : n;
    const forceAuction = Boolean(options && options.forceAuction);

    if (!forceAuction && maxDim <= SLOT_HUNGARIAN_MAX) {
        return solveHungarian(costMatrix, is2D, m, n, out);
    }

    const epsilon = options && Number.isFinite(options.epsilon) && options.epsilon > 0
        ? options.epsilon
        : SLOT_AUCTION_EPSILON;
    const maxIters = options && Number.isInteger(options.maxIters) && options.maxIters > 0
        ? options.maxIters
        : SLOT_AUCTION_MAX_ITERS;

    return solveEpsilonAuction(costMatrix, is2D, m, n, out, epsilon, maxIters);
}

/**
 * Computes total assigned cost for a slot assignment vector.
 */
export function computeAssignmentCost(costMatrix, numAgents, numSlots, assignment) {
    const is2D = Array.isArray(costMatrix[0]) || ArrayBuffer.isView(costMatrix[0]);
    let sum = 0;
    for (let i = 0; i < numAgents; i++) {
        const j = assignment[i];
        if (j < 0 || j >= numSlots) continue;
        sum += is2D ? costMatrix[i][j] : costMatrix[i * numSlots + j];
    }
    return sum;
}
