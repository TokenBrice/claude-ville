import { MAP_SIZE } from '../../config/constants.js';
import { HALF_W, HALF_H, bayer } from './SeaContract.js';

export function* boxBlur(src, dst, tmp, radius, width, height) {
    const span = radius * 2 + 1;
    for (let y = 0; y < height; y++) {
        if ((y & 15) === 0) yield;
        const row = y * width;
        let sum = 0;
        for (let k = -radius; k <= radius; k++) sum += src[row + Math.min(width - 1, Math.max(0, k))];
        for (let x = 0; x < width; x++) {
            tmp[row + x] = sum / span;
            const add = Math.min(width - 1, x + radius + 1);
            const sub = Math.max(0, x - radius);
            sum += src[row + add] - src[row + sub];
        }
    }
    for (let x = 0; x < width; x++) {
        if ((x & 15) === 0) yield;
        let sum = 0;
        for (let k = -radius; k <= radius; k++) sum += tmp[Math.min(height - 1, Math.max(0, k)) * width + x];
        for (let y = 0; y < height; y++) {
            dst[y * width + x] = sum / span;
            const add = Math.min(height - 1, y + radius + 1);
            const sub = Math.max(0, y - radius);
            sum += tmp[add * width + x] - tmp[sub * width + x];
        }
    }
}

// Two separable blurs on the 2 px grid round the Harbor footprint. The
// bake walks the work in bands. WebGPU drains it against its clipped grid.
function* harborMask(tilesByKey, waterMeta, coast) {
    const tiles = [];
    let left = Infinity, right = -Infinity, top = Infinity, bottom = -Infinity;
    for (let v = 0; v < MAP_SIZE; v++) for (let u = 0; u < MAP_SIZE; u++) {
        const key = u + ',' + v;
        if (!tilesByKey?.has(key) && waterMeta?.get(key)?.region !== 'harbor') continue;
        const x = (u - v) * HALF_W, y = (u + v) * HALF_H;
        left = Math.min(left, x - HALF_W); right = Math.max(right, x + HALF_W);
        top = Math.min(top, y - HALF_H); bottom = Math.max(bottom, y + HALF_H);
        tiles.push({ x, y });
    }
    if (!tiles.length) return { rect: [0, 0, 0, 0], edge: new Uint8Array(), seed: new Uint8Array() };
    const x0 = coast ? Math.max(coast.x, coast.x + 2 * ((left - coast.x) >> 1) - 64) : left - 64;
    const y0 = coast ? Math.max(coast.y, coast.y + 2 * ((top - coast.y) >> 1) - 64) : top - 64;
    const maxX = coast ? coast.x + 2 * coast.cols : Infinity;
    const maxY = coast ? coast.y + 2 * coast.rows : Infinity;
    const cols = Math.max(0, Math.min((maxX - x0) / 2, ((right - x0) >> 1) + 33));
    const rows = Math.max(0, Math.min((maxY - y0) / 2, ((bottom - y0) >> 1) + 33));
    const seed = new Uint8Array(cols * rows);
    for (const { x, y } of tiles) {
        yield;
        for (let j = -HALF_H; j < HALF_H; j += 2) for (let i = -HALF_W; i < HALF_W; i += 2) {
            if (Math.abs(i + 1) / HALF_W + Math.abs(j + 1) / HALF_H <= 1) {
                const row = (y + j - y0) >> 1, col = (x + i - x0) >> 1;
                if (row >= 0 && row < rows && col >= 0 && col < cols) seed[row * cols + col] = 1;
            }
        }
    }
    const blurred = new Float32Array(seed.length), tmp = new Float32Array(seed.length);
    yield* boxBlur(seed, blurred, tmp, 14, cols, rows);
    yield* boxBlur(blurred, blurred, tmp, 14, cols, rows);
    for (let j = 0; j < rows; j++) {
        if (!(j & 15)) yield;
        for (let i = 0; i < cols; i++) {
            const k = j * cols + i;
            if (!seed[k] && blurred[k] < 0.24) continue;
            seed[k] = 1;
            const x = x0 + i * 2, y = y0 + j * 2;
            left = Math.min(left, x); right = Math.max(right, x + 2);
            top = Math.min(top, y); bottom = Math.max(bottom, y + 2);
        }
    }
    left = Math.max(coast?.x ?? -Infinity, Math.floor((left - 10) / 2) * 2);
    top = Math.max(coast?.y ?? -Infinity, Math.floor((top - 10) / 2) * 2);
    const w = Math.max(0, Math.min(1024, maxX - left, Math.ceil((right + 10 - left) / 2) * 2));
    const h = Math.max(0, Math.min(512, maxY - top, Math.ceil((bottom + 10 - top) / 2) * 2));
    const edge = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) {
        if (!(y & 15)) yield;
        const row = ((y + top - y0) >> 1) * cols;
        for (let x = 0; x < w; x++) {
            if (!seed[row + ((x + left - x0) >> 1)]) continue;
            const k = y * w + x;
            edge[k] = 1 + Math.min(8, x ? edge[k - 1] : 0, y ? edge[k - w] : 0);
        }
    }
    for (let k = edge.length - 1; k >= 0; k--) {
        if (!(k & 8191)) yield;
        if (edge[k]) edge[k] = Math.min(edge[k], 1 + (k % w < w - 1 ? edge[k + 1] : 0), 1 + (k + w < edge.length ? edge[k + w] : 0));
    }
    return { rect: [left, top, w, h], edge, seed, cols, rows, x0, y0 };
}

export function harborBasin(terrain, coast) {
    const work = harborMask(terrain.harborTiles, terrain.waterMeta, coast);
    let step;
    do { step = work.next(); } while (!step.done);
    const { rect, edge, seed, cols, rows, x0, y0 } = step.value;
    const basin = new Uint16Array(coast.cols * coast.rows);
    for (let row = 0; cols && row < rows; row++) {
        const offset = (((y0 - coast.y) >> 1) + row) * coast.cols + ((x0 - coast.x) >> 1);
        basin.set(seed.subarray(row * cols, (row + 1) * cols), offset);
    }
    return { rect, edge, basin };
}

export function* planarOwnership(renderer) {
    const { rect: [left, top, w, h], edge } = yield* harborMask(renderer.harborWaterApronTiles, renderer.waterMeta);
    return (x, y) => x >= left && x < left + w && y >= top && y < top + h
        && bayer(x, y) < (edge[(y - top) * w + x - left] - 1) / 8;
}
