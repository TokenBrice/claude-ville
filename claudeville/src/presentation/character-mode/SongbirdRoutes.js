// The first three districts at village zoom, then the south bank and Forge
// pinewood. A pair of actual crowns frames each flight. The outward arc
// bows out over the adjoining water, the short return crosses the treetops.
import { LAND_BIRD_ROUTES } from '../../config/scenery.js';
import { ART_RAMPS } from '../../config/artPalette.js';
import { tileWorldX, tileWorldY } from './Projection.js';

const GROVES = [
    // Branch A, branch B, bend of the flight over the water (tile coords).
    [[15.95, 28.7], [17.6, 27.4], [13, 24]],
    [[21.16, 7.69], [21.16, 7.69], [17, 10]], // two boughs of the World Ash
    [[2.6, 20.7], [4.4, 21.7], [4, 24]],
    [[21.8, 28.9], [22.9, 27.1], [22, 24]],
    [[29.8, 32], [29.5, 33.8], [34, 33]],
];

function branch(trees, [x, y], side) {
    let nearest = null;
    let distance = 1.5;
    for (const tree of trees) {
        const d = Math.hypot(tree.tileX - x, tree.tileY - y);
        if (d >= distance) continue;
        distance = d;
        nearest = tree;
    }
    if (!nearest) return null;
    const { tileX, tileY, bounds } = nearest;
    const ash = nearest.tree.size === 'world';
    return {
        tileX, tileY,
        x: nearest.x + side * bounds.right * (ash ? 0.48 : 0.2),
        y: nearest.y + bounds.top * (ash ? 0.47 : 0.54),
    };
}

export function canopyRoutes(host) {
    const trees = host.treePropSprites || [];
    const routes = [];
    for (const [index, [start, end, bend]] of GROVES.entries()) {
        const a = branch(trees, start, -1);
        const b = branch(trees, end, 1);
        if (!a || !b) continue;
        const [x, y] = bend;
        const key = `${x},${y}`;
        if (!host.waterTiles.has(key) || host.bridgeTiles?.has(key) || host.harborWaterApronTiles?.has(key)) continue;
        const { phase, speed, wingRate, altitude } = LAND_BIRD_ROUTES[index];
        const outwardMs = Math.round(100 / speed);
        routes.push({
            a, b, phase, wingRate, altitude, outwardMs,
            bendX: tileWorldX(x, y), bendY: tileWorldY(x, y) - altitude,
            waterX: x, waterY: y,
            returnMs: Math.round(outwardMs * 0.55),
            periodMs: Math.round(outwardMs * 3.8),
            admitted: false, shelterAt: null,
        });
    }
    return routes;
}

// Stop at the *next* branch when the front arrives. Clamping the same
// clock sample also works when a whole flight elapses between draws.
export function canopyPose(route, motionMs, settling, still, out = {}) {
    const { a, b, phase, wingRate, altitude, outwardMs, returnMs, periodMs } = route;
    const turnAt = outwardMs + periodMs * 0.24;
    let t = still ? 0 : (motionMs + phase * periodMs) % periodMs;
    if (!settling || still) route.shelterAt = null;
    else {
        if (route.shelterAt == null) {
            const left = t < outwardMs ? outwardMs - t : t < turnAt ? 0 : Math.max(0, turnAt + returnMs - t);
            route.shelterAt = motionMs + left;
        }
        const hidden = motionMs - route.shelterAt;
        if (hidden >= 600) return null;
        if (hidden >= 0) t = (route.shelterAt + phase * periodMs) % periodMs;
    }
    const back = t >= turnAt;
    const from = back ? b : a;
    const to = back ? a : b;
    const u = Math.min(1, (back ? t - turnAt : t) / (back ? returnMs : outwardMs));
    out.perched = u <= 0 || u >= 1 || (settling && motionMs >= route.shelterAt);
    out.alpha = settling && !still ? Math.min(1, Math.ceil((route.shelterAt + 600 - motionMs) / 150) / 4) : 1;
    // Flare on landing. The outward quadratic passes through the bend
    // halfway along its arc. The bird clears both crowns on the way home.
    const p = u * u * (3 - 2 * u);
    const arc = 4 * p * (1 - p);
    const cx = (from.x + to.x) / 2;
    const cy = (from.y + to.y) / 2;
    const bow = back ? 0 : route.bendX - cx;
    const lift = back ? -altitude : route.bendY - cy;
    out.x = Math.round(from.x + (to.x - from.x) * p + bow * arc);
    out.y = Math.round(from.y + (to.y - from.y) * p + lift * arc - (out.perched ? 0 : 9 * Math.sin(2 * Math.PI * u) ** 2));
    out.tileX = from.tileX + (to.tileX - from.tileX) * p + (back ? 0 : route.waterX - (from.tileX + to.tileX) / 2) * arc;
    out.tileY = from.tileY + (to.tileY - from.tileY) * p + (back ? 0 : route.waterY - (from.tileY + to.tileY) / 2) * arc;
    out.facing = to.x - from.x + 4 * (1 - 2 * p) * bow < 0 ? -1 : 1;
    const beat = Math.floor((still ? 0 : motionMs) * wingRate / 500 + phase * 11) % 4;
    const glide = !back && u > 0.26 && u < 0.43;
    out.frame = glide || beat % 2 ? 'prop.songbird' : beat === 0 ? 'prop.songbird.up' : 'prop.songbird.down';
    return out;
}

// Folded wing, rust breast, forked tail and two feet. One run per colour
// strip, using the same albedo as the flying art. Feet sit at (0,0).
const PERCH = [
    '...........dddd....',
    '..........dmmhhd...',
    '.........dmmhhdmd..',
    '........ddmmhhrrdhh',
    '......ddmmmddrrrd..',
    '.....dmmhhmmdbrrd..',
    '....dmmmmbbbdrrrd..',
    '...dbbbbhhmdbrrd...',
    'dddbbmmmbbdhhhd....',
    '.dbbbbdddhhhhd.....',
    '..dddd...dddd......',
    '.dd......d..d......',
];
const TONES = { d: ART_RAMPS.ashlar[1], m: ART_RAMPS.timber[3], b: ART_RAMPS.timber[1], h: ART_RAMPS.sand[2], r: ART_RAMPS.clothCrimson[1] };
const STRIPS = Object.entries(TONES).map(([key, color]) => {
    const runs = [];
    for (const [y, row] of PERCH.entries()) {
        for (const match of row.matchAll(new RegExp(key + '+', 'g'))) {
            runs.push([match.index - 10, y - 11, match[0].length]);
        }
    }
    return { color, runs };
});

export function drawPerchedSongbird(ctx, wildlife) {
    for (const { color, runs } of STRIPS) {
        ctx.fillStyle = wildlife._gradedColor(color);
        for (const [x, y, width] of runs) ctx.fillRect(x, y, width, 1);
    }
}
