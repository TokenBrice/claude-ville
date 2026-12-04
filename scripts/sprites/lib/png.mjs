import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { PNG } from 'pngjs';

export function readPng(path) {
    return PNG.sync.read(readFileSync(path));
}

// Buffers and both byte-array raster types can share their pixel storage.
function asBuffer(data) {
    return Buffer.isBuffer(data) ? data : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
}

export function encodePng(image, options) {
    return PNG.sync.write({ ...image, data: asBuffer(image.data) }, options);
}

export function writePng(path, image, options) {
    writeFileSync(path, encodePng(image, options));
}

export function writePngWithParents(path, image) {
    mkdirSync(dirname(path), { recursive: true });
    writePng(path, image);
}

export function blankPng(width, height) {
    const png = new PNG({ width, height });
    png.data.fill(0);
    return png;
}

export function clonePng(src) {
    const out = new PNG({ width: src.width, height: src.height });
    src.data.copy(out.data);
    return out;
}

export function resizeNearest(src, width, height) {
    if (src.width === width && src.height === height) return src;
    const out = new PNG({ width, height });
    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            const sx = Math.min(src.width - 1, Math.floor(x * src.width / width));
            const sy = Math.min(src.height - 1, Math.floor(y * src.height / height));
            const si = (src.width * sy + sx) << 2;
            const di = (out.width * y + x) << 2;
            out.data.set(src.data.subarray(si, si + 4), di);
        }
    }
    return out;
}

export function samePixels(a, b) {
    return a.width === b.width && a.height === b.height && Buffer.compare(asBuffer(a.data), asBuffer(b.data)) === 0;
}

export function setPx(png, x, y, rgb, a = 255) {
    if (x < 0 || y < 0 || x >= png.width || y >= png.height) return;
    const i = (y * png.width + x) * 4;
    png.data[i] = rgb[0];
    png.data[i + 1] = rgb[1];
    png.data[i + 2] = rgb[2];
    png.data[i + 3] = a;
}

export function alphaAt(png, x, y) {
    if (x < 0 || y < 0 || x >= png.width || y >= png.height) return 0;
    return png.data[(y * png.width + x) * 4 + 3];
}

export function inPolygon(poly, x, y) {
    let inside = false;
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
        const [xi, yi] = poly[i];
        const [xj, yj] = poly[j];
        if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
    }
    return inside;
}
