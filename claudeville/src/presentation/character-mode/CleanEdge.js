// torcado's cleanEdge (MIT, 2022), ported from the GLSL in the
// PixelTechnique prototype (SLOPE + CLEANUP, similarity threshold 0, line
// width 1): a pixel-art-aware resampler. ClaudeVille uses it only at bake or
// cache time (3.8 / PT-6: hull roll frames, the Codex weapon angle cache),
// never as a live sampler. `src` is any { data, width, height } RGBA8 image
// (ImageData, a pngjs PNG).

// Keep the 21 taps as RGBA words. Normalize only for distances, with the
// original double-precision divisions so near ties keep their ordering.
const UNIT = Float64Array.from({ length: 256 }, (_, i) => i / 255);
function texel(src, x, y) {
    if (x < 0 || y < 0 || x >= src.width || y >= src.height) return 0;
    const i = (src.width * y + x) << 2;
    const d = src.data;
    return d[i] | (d[i + 1] << 8) | (d[i + 2] << 16) | (d[i + 3] << 24);
}

const MIN_W = 0.45; const MAX_W = 1.142;
const LINE_W = Math.max(MIN_W, Math.min(MAX_W, 1.0));
function cd(a, b) {
    if (a === b) return 0;
    return Math.hypot(UNIT[a & 255] - UNIT[b & 255],
        UNIT[(a >> 8) & 255] - UNIT[(b >> 8) & 255],
        UNIT[(a >> 16) & 255] - UNIT[(b >> 16) & 255],
        UNIT[a >>> 24] - UNIT[b >>> 24]);
}
function similar(a, b) { return a === b || ((a | b) >>> 24) === 0; }
function similar3(a, b, c) { return similar(a, b) && similar(b, c); }
function similar4(a, b, c, d) { return similar(a, b) && similar(b, c) && similar(c, d); }
function distanceToWhite(c) {
    return Math.hypot(UNIT[c & 255] - 1, UNIT[(c >> 8) & 255] - 1, UNIT[(c >> 16) & 255] - 1);
}
function higher(t, o) {
    if (similar(t, o)) return false;
    if ((t >>> 24) === (o >>> 24)) return distanceToWhite(t) < distanceToWhite(o);
    return (t >>> 24) > (o >>> 24);
}

// Line endpoints are offsets from the texel centre in the tap directions.
function distToLine(px, py, dx, dy, x1, y1, x2, y2, flip = false) {
    const nx = (y2 - y1) * dy;
    const ny = (x1 - x2) * dx;
    const len = Math.hypot(nx, ny);
    const sign = (nx * dx + ny * dy > 0) !== flip ? 1 : -1;
    return sign * ((nx / len) * (0.5 + x1 * dx - px) + (ny / len) * (0.5 + y1 * dy - py));
}
const NONE = null;
function sliceDist(px, py, dx, dy, ub, u, uf, uff, b, c, f, ff, db, d, df, dff, ddb, dd, ddf) {
    const distAgainst = 4 * cd(f, d) + cd(uf, c) + cd(c, db) + cd(ff, df) + cd(df, dd);
    const distTowards = 4 * cd(c, df) + cd(u, f) + cd(f, dff) + cd(b, d) + cd(d, ddf);
    let shouldSlice = (distAgainst < distTowards) || ((distAgainst < distTowards + 0.001) && !higher(c, f));
    if (similar4(f, d, b, u) && similar4(uf, df, db, ub) && !similar(c, f)) shouldSlice = false;
    if (!shouldSlice) return NONE;
    let dist = 1; let flip = false;
    if (similar3(f, d, db) && !similar3(f, d, b) && !similar(uf, db)) {
        if (!(similar(c, df) && higher(c, f))) { if (higher(c, f)) flip = true; if (similar(u, f) && !similar(c, df) && !higher(c, u)) flip = true; }
        if (flip) dist = LINE_W - distToLine(px, py, dx, dy, 1.5, -1.0, -0.5, 0.0, true);
        else dist = distToLine(px, py, dx, dy, 1.5, 0.0, -0.5, 1.0);
        if (!flip && similar(c, uf) && !(similar3(c, uf, uff) && !similar3(c, uf, ff) && !similar(d, uff))) {
            dist = Math.min(dist, distToLine(px, py, dx, dy, 2.0, -1.0, 0.0, 1.0));
        }
        dist -= LINE_W / 2;
        return dist <= 0 ? (cd(c, f) <= cd(c, d) ? f : d) : NONE;
    } else if (similar3(uf, f, d) && !similar3(u, f, d) && !similar(uf, db)) {
        if (!(similar(c, df) && higher(c, d))) { if (higher(c, d)) flip = true; if (similar(b, d) && !similar(c, df) && !higher(c, d)) flip = true; }
        if (flip) dist = LINE_W - distToLine(px, py, dx, dy, 0.0, -0.5, -1.0, 1.5, true);
        else dist = distToLine(px, py, dx, dy, 1.0, -0.5, 0.0, 1.5);
        if (!flip && similar(c, db) && !(similar3(c, db, ddb) && !similar3(c, db, dd) && !similar(f, ddb))) {
            dist = Math.min(dist, distToLine(px, py, dx, dy, 1.0, 0.0, -1.0, 2.0));
        }
        dist -= LINE_W / 2;
        return dist <= 0 ? (cd(c, f) <= cd(c, d) ? f : d) : NONE;
    } else if (similar(f, d)) {
        if (similar(c, df) && higher(c, f)) { if (!similar(c, dd) && !similar(c, ff)) flip = true; }
        else { if (higher(c, f)) flip = true; if (!similar(c, b) && similar4(b, f, d, u)) flip = true; }
        if (((similar(f, db) && similar3(u, f, df)) || (similar(uf, d) && similar3(b, d, df))) && !similar(c, df)) flip = true;
        if (flip) dist = LINE_W - distToLine(px, py, dx, dy, 1.0, -1.0, -1.0, 1.0, true);
        else dist = distToLine(px, py, dx, dy, 1.0, 0.0, 0.0, 1.0);
        if (!flip && similar3(c, uf, uff) && !similar3(c, uf, ff) && !similar(d, uff)) {
            dist = Math.max(dist, distToLine(px, py, dx, dy, 1.5, 0.0, -0.5, 1.0));
        }
        if (!flip && similar3(ddb, db, c) && !similar3(dd, db, c) && !similar(ddb, f)) {
            dist = Math.max(dist, distToLine(px, py, dx, dy, 1.0, -0.5, 0.0, 1.5));
        }
        dist -= LINE_W / 2;
        return dist <= 0 ? (cd(c, f) <= cd(c, d) ? f : d) : NONE;
    } else if (similar3(ff, df, d) && !similar3(ff, df, c) && !similar(uff, d)) {
        if (!(similar(f, dff) && higher(f, ff))) { if (higher(f, ff)) flip = true; if (similar(uf, ff) && !similar(f, dff) && !higher(f, uf)) flip = true; }
        if (flip) dist = LINE_W - distToLine(px, py, dx, dy, 2.5, -1.0, 0.5, 0.0, true);
        else dist = distToLine(px, py, dx, dy, 2.5, 0.0, 0.5, 1.0);
        dist -= LINE_W / 2;
        return dist <= 0 ? (cd(f, ff) <= cd(f, df) ? ff : df) : NONE;
    } else if (similar3(f, df, dd) && !similar3(c, df, dd) && !similar(f, ddb)) {
        if (!(similar(d, ddf) && higher(d, dd))) { if (higher(d, dd)) flip = true; if (similar(db, dd) && !similar(d, ddf) && !higher(d, dd)) flip = true; }
        if (flip) dist = LINE_W - distToLine(px, py, dx, dy, 0.0, 0.5, -1.0, 2.5, true);
        else dist = distToLine(px, py, dx, dy, 1.0, 0.5, 0.0, 2.5);
        dist -= LINE_W / 2;
        return dist <= 0 ? (cd(d, df) <= cd(d, dd) ? df : dd) : NONE;
    }
    return NONE;
}
function cleanEdgeSample(src, cx, cy, px, py) {
    const dx = px < 0.5 ? -1 : 1;
    const dy = py < 0.5 ? -1 : 1;
    const uub = texel(src, cx - dx, cy - 2 * dy);
    const uu = texel(src, cx, cy - 2 * dy);
    const uuf = texel(src, cx + dx, cy - 2 * dy);
    const ubb = texel(src, cx - 2 * dx, cy - 2 * dy);
    const ub = texel(src, cx - dx, cy - dy);
    const u = texel(src, cx, cy - dy);
    const uf = texel(src, cx + dx, cy - dy);
    const uff = texel(src, cx + 2 * dx, cy - dy);
    const bb = texel(src, cx - 2 * dx, cy);
    const b = texel(src, cx - dx, cy);
    const c = texel(src, cx, cy);
    const f = texel(src, cx + dx, cy);
    const ff = texel(src, cx + 2 * dx, cy);
    const dbb = texel(src, cx - 2 * dx, cy + dy);
    const db = texel(src, cx - dx, cy + dy);
    const d = texel(src, cx, cy + dy);
    const df = texel(src, cx + dx, cy + dy);
    const dff = texel(src, cx + 2 * dx, cy + dy);
    const ddb = texel(src, cx - dx, cy + 2 * dy);
    const dd = texel(src, cx, cy + 2 * dy);
    const ddf = texel(src, cx + dx, cy + 2 * dy);
    // Last matching slice wins. Zero is a valid transparent replacement.
    const x = (px - 0.5) + 0.5, y = (py - 0.5) + 0.5;
    return sliceDist(x, 0.5 - (py - 0.5), dx, dy, db, d, df, dff, b, c, f, ff, ub, u, uf, uff, uub, uu, uuf)
        ?? sliceDist(0.5 - (px - 0.5), y, dx, dy, uf, u, ub, ubb, f, c, b, bb, df, d, db, dbb, ddf, dd, ddb)
        ?? sliceDist(x, y, dx, dy, ub, u, uf, uff, b, c, f, ff, db, d, df, dff, ddb, dd, ddf)
        ?? c;
}

// Every tap cleanEdgeSample reads lies within 2 texels of the centre texel.
function clearWindow(src, cx, cy) {
    const d = src.data;
    for (let y = cy - 2; y <= cy + 2; y++) {
        if (y < 0 || y >= src.height) continue;
        for (let x = cx - 2; x <= cx + 2; x++) {
            if (x < 0 || x >= src.width) continue;
            if (d[((src.width * y + x) << 2) + 3] !== 0) return false;
        }
    }
    return true;
}

// Resample `src` into a `width` x `height` RGBA8 buffer: `inverse(x, y)`
// maps an output pixel centre to a continuous source coordinate (texels).
// Output alpha is binary, like the art.
export function resampleCleanEdge(src, width, height, inverse, out = new Uint8ClampedArray(width * height * 4)) {
    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            const point = inverse(x + 0.5, y + 0.5);
            const sx = point[0], sy = point[1];
            const cx = Math.floor(sx), cy = Math.floor(sy);
            const i = (y * width + x) << 2;
            if (clearWindow(src, cx, cy)) { out[i + 3] = 0; continue; }
            const c = cleanEdgeSample(src, cx, cy, sx - cx, sy - cy);
            if ((c >>> 24) < 128) { out[i + 3] = 0; continue; }
            out[i] = c & 255;
            out[i + 1] = (c >> 8) & 255;
            out[i + 2] = (c >> 16) & 255;
            out[i + 3] = 255;
        }
    }
    return out;
}
